// PLAN <epic> (spec §3.3): the owner writes the child-task list as a JSON file in the printed schema;
// baton validates it (every problem listed, the action stays open) and creates the tasks. The agent
// never creates a task itself.
//
// Partial failure: the intent (an L1 exec with the hash of the plan) is written first, every child
// is marked PENDING in the task store (`baton_plan_pending` = `<hash>:<index>`, which does not make
// it dispatchable) and recorded in L1 as it is made, so a rerun creates only the missing ones. Only
// when every child exists and every dependency is recorded does a commit phase set `baton_plan` on
// each (markPlanned), which is what lets the dispatcher hand a child out. A different plan for the same epic is refused,
// naming the recorded hash.

import { textHash } from "../audit/hash.ts";
import type { StopReason } from "../core/actions.ts";
import { forbiddenReason } from "../core/sanitize.ts";
import type { ActionLog, ActionRecord } from "../log/actions.ts";
import type { GateLock } from "../request/gate_flow.ts";
import type { TaskStore } from "../store/port.ts";
import { planChildCommand, planDoneCommand, planIntentCommand, recordedPlan } from "./facts.ts";

export const PLAN_LIMITS = {
  minChildren: 1,
  maxChildren: 20,
  title: 200,
  description: 4000,
  labels: 8,
  label: 40,
} as const;

export interface PlanChild {
  title: string;
  description: string;
  depends_on: number[];
  labels: string[];
}

export interface Plan {
  children: PlanChild[];
}

/** Labels that carry a meaning in baton (the dispatch, the gates, the model); a plan may not set them. */
const RESERVED_LABELS = new Set(["request", "needs-reply", "user-feedback", "gate"]);
const LABEL = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The text of the printed schema (one line). */
export const PLAN_SCHEMA =
  '{"children": [{"title": "<1-200 chars>", "description": "<1-4000 chars>", ' +
  '"depends_on": [<index of an EARLIER child>, ...] (optional), "labels": ["<label>", ...] (optional)}, ...]}' +
  ` with ${PLAN_LIMITS.minChildren}-${PLAN_LIMITS.maxChildren} children; no other keys`;

/**
 * Validate the parsed plan file against the closed schema. Every problem is listed. `depends_on`
 * names only EARLIER children (a smaller index), so the dependencies cannot form a cycle. Text must
 * carry no local path or secret (src/core/sanitize.ts).
 */
export function validatePlan(raw: unknown): { plan?: Plan; problems: string[] } {
  const problems: string[] = [];
  if (!isObj(raw)) return { problems: ["the file must be a JSON object"] };
  for (const k of Object.keys(raw)) if (k !== "children") problems.push(`unknown key "${k}"`);
  const list = raw.children;
  if (!Array.isArray(list)) return { problems: [...problems, '"children" must be an array'] };
  if (list.length < PLAN_LIMITS.minChildren || list.length > PLAN_LIMITS.maxChildren) {
    problems.push(
      `"children" must have ${PLAN_LIMITS.minChildren}-${PLAN_LIMITS.maxChildren} entries (got ${list.length})`,
    );
  }
  const children: PlanChild[] = [];
  list.forEach((c, i) => {
    const at = `children[${i}]`;
    if (!isObj(c)) {
      problems.push(`${at} must be an object`);
      return;
    }
    for (const k of Object.keys(c)) {
      if (!["title", "description", "depends_on", "labels"].includes(k)) {
        problems.push(`${at}: unknown key "${k}"`);
      }
    }
    const text = (key: "title" | "description", max: number): string => {
      const v = c[key];
      if (typeof v !== "string" || v.trim().length < 1) {
        problems.push(`${at}.${key} must be a non-empty string`);
        return "";
      }
      if (v.length > max) problems.push(`${at}.${key} is longer than ${max} characters`);
      if (key === "title" && /[\r\n]/.test(v)) problems.push(`${at}.title must be one line`);
      const bad = forbiddenReason(v);
      if (bad) problems.push(`${at}.${key} ${bad}`);
      return v;
    };
    const title = text("title", PLAN_LIMITS.title);
    const description = text("description", PLAN_LIMITS.description);
    const depends_on: number[] = [];
    if (c.depends_on !== undefined) {
      if (!Array.isArray(c.depends_on)) problems.push(`${at}.depends_on must be an array`);
      else {
        for (const d of c.depends_on) {
          if (!Number.isInteger(d) || (d as number) < 0 || (d as number) >= i) {
            problems.push(
              `${at}.depends_on has an entry (${typeof d}) that is not the index of an earlier child`,
            );
          } else if (depends_on.includes(d as number)) {
            problems.push(`${at}.depends_on lists ${d} twice`);
          } else depends_on.push(d as number);
        }
      }
    }
    const labels: string[] = [];
    if (c.labels !== undefined) {
      if (!Array.isArray(c.labels)) problems.push(`${at}.labels must be an array`);
      else {
        if (c.labels.length > PLAN_LIMITS.labels) {
          problems.push(`${at}.labels has more than ${PLAN_LIMITS.labels} entries`);
        }
        for (const l of c.labels) {
          if (typeof l !== "string" || !LABEL.test(l) || l.length > PLAN_LIMITS.label) {
            // the rejected value is never echoed: it may be the secret the check exists for
            problems.push(`${at}.labels has an entry that is not a plain label`);
          } else if (RESERVED_LABELS.has(l)) {
            problems.push(`${at}.labels: "${l}" is reserved`);
          } else if (forbiddenReason(l)) {
            // the same secret / local-path boundary as the title and description
            problems.push(`${at}.labels has an entry that ${forbiddenReason(l)}`);
          } else if (!labels.includes(l)) labels.push(l);
        }
      }
    }
    children.push({
      title,
      description,
      depends_on: depends_on.sort((a, b) => a - b),
      labels: labels.sort(),
    });
  });
  return problems.length > 0 ? { problems } : { plan: { children }, problems };
}

/** The hash of a validated plan for one epic (the intent record and the child marks carry it). */
export async function planHash(epic: string, plan: Plan): Promise<string> {
  return (await textHash(`${epic}\n${JSON.stringify(plan.children)}`)).slice(0, 16);
}

export interface PlanDeps {
  log: ActionLog;
  lock: GateLock;
  /** The dispatch lock, taken before `lock` and released after it. */
  dispatchLock: GateLock;
  /** The store of the session that holds the epic (the action's session). */
  store: TaskStore;
  readFile(path: string): Promise<string>;
  readStop(): Promise<StopReason | undefined>;
}

export type PlanOutcome =
  | { ok: true; messages: string[] }
  | { ok: false; error: string; supersede?: boolean };

const fail = (error: string, supersede = false): PlanOutcome => ({ ok: false, error, supersede });
const msg = (e: unknown) => e instanceof Error ? e.message : String(e);

/** `baton done <PLAN action> --result filled --file <plan json>`. */
export async function handlePlanDone(
  deps: PlanDeps,
  a: ActionRecord,
  file: string | undefined,
): Promise<PlanOutcome> {
  const epic = a.task ?? a.detail;
  if (!epic) return fail("the PLAN action names no epic", true);
  if (file === undefined) return fail("PLAN needs --file <the plan json>");
  let raw: unknown;
  try {
    raw = JSON.parse(await deps.readFile(file));
  } catch (e) {
    return fail(`the plan file could not be read as JSON (${msg(e)})`);
  }
  const v = validatePlan(raw);
  if (!v.plan) return fail(`the plan is not valid: ${v.problems.join("; ")}`);
  const plan = v.plan;
  const hash = await planHash(epic, plan);
  const store = deps.store;
  if (!store.listChildren || !store.createChild || !store.addBlocker || !store.markPlanned) {
    return fail("the task store cannot create children");
  }
  // Lock order, everywhere: the dispatch lock first, then the gate lock. The children are made
  // and then given their dependencies (two phases); no dispatch may run in between, or a dependent
  // child could be handed out before its blocker is recorded.
  let releaseDispatch: (() => Promise<void>) | undefined;
  let release: (() => Promise<void>) | undefined;
  try {
    releaseDispatch = await deps.dispatchLock();
  } catch (e) {
    return fail(`the dispatch lock could not be taken (${msg(e)}); nothing was written, retry`);
  }
  try {
    release = await deps.lock();
  } catch (e) {
    await releaseDispatch().catch(() => {});
    return fail(`the gate lock could not be taken (${msg(e)}); nothing was written, retry`);
  }
  try {
    // The premise, read again under the lock: the epic is this session's, started, and has no
    // children but this plan's.
    const task = await store.getTask(epic);
    if (!task || task.type !== "epic") return fail(`${epic} is not an epic`, true);
    if (task.state.status !== "InProgress" || task.state.assignee !== "AgentA") {
      return fail(`${epic} is no longer your started epic`, true);
    }
    if (task.openBlockers.length > 0 || task.state.open_blocker) {
      return fail(`${epic} has an open blocker; the plan was not applied`);
    }
    if (await deps.readStop()) {
      return fail("a lifecycle stop is active; the plan was not applied");
    }
    const kids = await store.listChildren(epic);
    if (!kids) return fail(`${epic} was not found`, true);
    const events = await deps.log.events();
    const rec = recordedPlan(events, epic);
    if (rec?.done) return fail(`${epic} was already planned (plan ${rec.hash})`, true);
    if (rec && rec.hash !== hash) {
      return fail(
        `a different plan was begun for ${epic} (recorded plan ${rec.hash}, this file is ${hash}); ` +
          "finish it with the same file",
      );
    }
    const mine = new Map<number, string>();
    const committed = new Set<number>(); // children already released (their mark is not pending)
    const foreign: string[] = [];
    for (const k of kids) {
      const m = k.plan ? new RegExp(`^${hash}:(\\d+)$`).exec(k.plan) : null;
      const i = m ? Number(m[1]) : -1;
      if (i >= 0 && i < plan.children.length && !mine.has(i)) {
        mine.set(i, k.id);
        if (k.planned !== false) committed.add(i);
      } else foreign.push(k.id);
    }
    if (foreign.length > 0) {
      return fail(
        `${epic} already has children that this plan did not make (${foreign.join(", ")}); ` +
          "nothing was created",
        !rec,
      );
    }
    if (!rec) {
      await deps.log.exec({
        id: a.id,
        session: a.session,
        command: planIntentCommand(epic),
        ok: true,
        detail: hash,
      });
    }
    for (let i = 0; i < plan.children.length; i++) {
      if (mine.has(i)) continue;
      const c = plan.children[i];
      try {
        const id = await store.createChild(epic, {
          title: c.title,
          description: c.description,
          labels: c.labels,
          plan: `${hash}:${i}`,
        });
        mine.set(i, id);
        await deps.log.exec({
          id: a.id,
          session: a.session,
          command: planChildCommand(epic, i, id),
          ok: true,
        });
      } catch (e) {
        await deps.log.exec({
          id: a.id,
          session: a.session,
          command: `plan ${epic} child ${i}`,
          ok: false,
          detail: msg(e),
        });
        return fail(
          `child ${i} could not be created (${
            msg(e)
          }); report the same file again to create the rest`,
        );
      }
    }
    for (let i = 0; i < plan.children.length; i++) {
      for (const j of plan.children[i].depends_on) {
        try {
          await store.addBlocker(mine.get(i)!, mine.get(j)!);
        } catch (e) {
          await deps.log.exec({
            id: a.id,
            session: a.session,
            command: `plan ${epic} dep ${i} ${j}`,
            ok: false,
            detail: msg(e),
          });
          return fail(
            `the dependency of child ${i} on child ${j} could not be added (${msg(e)}); ` +
              "report the same file again to finish",
          );
        }
      }
    }
    // Commit phase: only now, with every child made and every dependency recorded, do the children
    // become dispatchable. Done before the L1 done record: if it is lost, a rerun finds the children
    // committed (idempotent) and writes the record; the other order could record a plan whose
    // children are stuck pending.
    for (let i = 0; i < plan.children.length; i++) {
      if (committed.has(i)) continue;
      try {
        await store.markPlanned(mine.get(i)!, `${hash}:${i}`);
      } catch (e) {
        await deps.log.exec({
          id: a.id,
          session: a.session,
          command: `plan ${epic} commit ${i}`,
          ok: false,
          detail: msg(e),
        });
        return fail(
          `child ${i} could not be released to the queue (${msg(e)}); ` +
            "report the same file again to finish",
        );
      }
    }
    await deps.log.exec({
      id: a.id,
      session: a.session,
      command: planDoneCommand(epic),
      ok: true,
    });
    return {
      ok: true,
      messages: [
        `plan ${hash}: ${plan.children.length} child task(s) of ${epic} are in the queue: ${
          plan.children.map((_, i) => mine.get(i)).join(", ")
        }`,
      ],
    };
  } catch (e) {
    return fail(`the plan could not be applied (${msg(e)}); report the same file again`);
  } finally {
    await release?.().catch(() => {});
    await releaseDispatch?.().catch(() => {});
  }
}
