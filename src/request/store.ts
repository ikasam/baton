// How a request lives in beads (spec §1 "the unit", §3.2): a task labeled `request`.
//
//   metadata request_criteria, request_due   fixed fields written once, by RECEIVE
//   metadata request_fixed_sha256            hash of both, to detect a raw `bd` edit
//   metadata request_created_by              `RECEIVE:<action id>`: the only creator
//   metadata request_state                   a state of spec/request.fsl (enum names)
//   metadata request_rejections, request_wh  the model's saturating counters (R1, R3)
//   metadata request_accepted_at             set by `accept` (R2)
//
// This store has no generic create: `receive()` is the only way a request comes into being, and
// every request it did not create (a raw `bd create -l request`) reads as invalid and is never
// written. Transitions go through `applyRequest`; the fixed fields are never part of a write.
// Like the task store, the database is the explicit `beadsDir` only, and the child `bd` gets a
// clean environment (bdEnv).
//
// Limit: `bd update` can guard on status and assignee only, not on metadata. A write is guarded
// by the beads status read, verified after by a re-read (fail closed), but two writers racing on
// the same request could both pass the check. Request writes come from the one RECEIVE/orchestrator
// path of a baton instance.

import { isRfc3339, META_REQUEST_REF, safeTitle } from "./fields.ts";
import { type BdRunner, defaultRunner } from "../store/beads.ts";
import { type BeadsIssue, parseListIds, parseShow } from "../store/beads_parse.ts";
import { InvariantError } from "../store/port.ts";
import {
  applyRequest,
  isRequestStatus,
  REQUEST_INIT,
  type RequestAction,
  type RequestState,
  violatedInvariants,
} from "./request.ts";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const LABEL_REQUEST = "request";
export const META_CRITERIA = "request_criteria";
export const META_DUE = "request_due";
export const META_FIXED_HASH = "request_fixed_sha256";
export const META_CREATED_BY = "request_created_by";

export const META_STATE = "request_state";
export const META_REJECTIONS = "request_rejections";
export const META_WH = "request_wh";
export const META_ACCEPTED_AT = "request_accepted_at";
/** The L1 exec commands of the lifecycle: `baton request plan` and a derived transition. */
export const REQUEST_PLANNED = "request_planned";
export const REQUEST_STEP = "request_step";
/** L1 exec command of an accept or reject: `request_decided <request> <accept|reject> by=<actor>`. */
export const REQUEST_DECIDED = "request_decided";
export { META_REQUEST_REF };

/** Written only by RECEIVE and never changed afterwards. */
export const FIXED_KEYS: readonly string[] = [
  META_CRITERIA,
  META_DUE,
  META_FIXED_HASH,
  META_CREATED_BY,
];
/** Written only by `apply` (through the model). */
const MODEL_KEYS: readonly string[] = [META_STATE, META_REJECTIONS, META_WH, META_ACCEPTED_AT];
/** The only metadata a caller may add or change through `update`. */
export const FREE_PREFIX = "request_note_";

export interface RequestView {
  id: string;
  title: string;
  /** False when the task is not a request this store may write (see `problems`). */
  valid: boolean;
  problems: string[];
  state: RequestState<string, string>;
  /** The RECEIVE action that created it. */
  createdBy: string;
  acceptedAt?: string;
  /** The beads status (`open` until accepted, then `closed`). */
  beadsStatus: string;
}

export type RequestOutcome =
  | { ok: true; view: RequestView }
  | { ok: false; reason: string };

export interface ReceiveInput {
  criteria: string;
  due: string;
  title: string;
  /** The id of the RECEIVE action: makes the creation idempotent across a crash before `done`. */
  action: string;
}

export interface RequestStoreOptions {
  /** Explicit absolute `.beads` directory; never inferred, BEADS_DIR is never read. */
  beadsDir: string;
  /** The acting session (BEADS_ACTOR of the child). */
  session: string;
  runner?: BdRunner;
  clock?: () => Date;
}

export class RequestStore {
  readonly #dir: string;
  readonly #session: string;
  readonly #run: BdRunner;
  readonly #clock: () => Date;

  constructor(opts: RequestStoreOptions) {
    if (!opts.beadsDir || !opts.beadsDir.startsWith("/")) {
      throw new Error(
        "RequestStore needs an explicit absolute beadsDir; it never falls back to BEADS_DIR",
      );
    }
    if (!opts.session) throw new Error("RequestStore needs the acting session name");
    this.#dir = opts.beadsDir;
    this.#session = opts.session;
    this.#run = opts.runner ?? defaultRunner;
    this.#clock = opts.clock ?? (() => new Date());
  }

  async #bdOk(args: string[]): Promise<string> {
    const r = await this.#run(args, this.#dir, this.#session);
    if (r.code !== 0) {
      throw new Error(
        `bd ${args[0]} failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`,
      );
    }
    return r.stdout;
  }

  async #issue(id: string): Promise<BeadsIssue | null> {
    const r = await this.#run(["show", id], this.#dir, this.#session);
    if (r.code !== 0) {
      if (/not found|no issues found/i.test(r.stderr + r.stdout)) return null;
      throw new Error(`bd show failed (exit ${r.code}): ${r.stderr.trim()}`);
    }
    return parseShow(r.stdout).find((i) => i.id === id) ?? null;
  }

  /**
   * RECEIVE `new_request`: create the request task with its fixed fields, in state Received. The
   * only creator. Idempotent per RECEIVE action id: a retry after a crash returns the task the
   * first attempt made.
   */
  async receive(input: ReceiveInput): Promise<RequestOutcome> {
    if (!input.criteria.trim()) return { ok: false, reason: "empty acceptance criteria" };
    if (!isRfc3339(input.due)) {
      return { ok: false, reason: "bad due date: RFC 3339 with an explicit zone is required" };
    }
    const createdBy = `RECEIVE:${input.action}`;
    const existing = (await this.list()).find((r) => r.createdBy === createdBy);
    if (existing) return { ok: true, view: existing };

    const init: RequestState<string, string> = { ...REQUEST_INIT, crit: "", due: "" };
    const res = applyRequest(init, {
      name: "receive",
      params: { c: input.criteria, d: input.due },
    });
    if (!res.ok) return { ok: false, reason: res.reason };
    const metadata = {
      [META_CRITERIA]: input.criteria,
      [META_DUE]: input.due,
      [META_FIXED_HASH]: await fixedHash(input.criteria, input.due),
      [META_CREATED_BY]: createdBy,
      [META_STATE]: res.state.st,
      [META_REJECTIONS]: String(res.state.rejections),
      [META_WH]: String(res.state.wh),
    };
    const out = JSON.parse(
      await this.#bdOk([
        "create",
        "-t",
        "task",
        "-l",
        LABEL_REQUEST,
        "-d",
        input.criteria,
        "--metadata",
        JSON.stringify(metadata),
        // `--title=<t>` is one argument: it can never be read as a flag (bd's own `--` is
        // counted as a second positional), and safeTitle keeps the stored title readable.
        `--title=${safeTitle(input.title)}`,
      ]),
    );
    const id = (Array.isArray(out) ? out[0] : out)?.id;
    if (typeof id !== "string") throw new Error("unexpected bd create output: no id");
    const view = await this.get(id);
    if (!view || !view.valid) {
      throw new InvariantError(id, [], `created request reads back invalid: ${view?.problems}`);
    }
    return { ok: true, view };
  }

  async get(id: string): Promise<RequestView | null> {
    const issue = await this.#issue(id);
    return issue ? await toView(issue) : null;
  }

  /** Every task labeled `request`, valid or not, closed ones included. */
  async list(): Promise<RequestView[]> {
    const ids = parseListIds(
      await this.#bdOk(["list", "--label", LABEL_REQUEST, "--all", "--limit", "0"]),
    );
    if (ids.length === 0) return [];
    const issues = parseShow(await this.#bdOk(["show", ...ids]));
    const views: RequestView[] = [];
    for (const i of issues) if (i.labels.includes(LABEL_REQUEST)) views.push(await toView(i));
    return views;
  }

  /** One transition of the model (not `receive`: only `receive()` creates). */
  async apply(
    id: string,
    name: Exclude<RequestAction["name"], "receive">,
  ): Promise<RequestOutcome> {
    const issue = await this.#issue(id);
    if (!issue) return { ok: false, reason: `request ${id} not found` };
    const cur = await toView(issue);
    if (!cur.valid) {
      return { ok: false, reason: `${id} is not a valid request (${cur.problems.join("; ")})` };
    }
    const res = applyRequest(cur.state, { name, params: {} } as RequestAction<string, string>);
    if (!res.ok) return { ok: false, reason: res.reason };
    const inv = violatedInvariants(res.state);
    if (inv.length) return { ok: false, reason: `would violate ${inv.join(",")}` };

    const set: string[] = [];
    if (res.state.st !== cur.state.st) set.push("--set-metadata", `${META_STATE}=${res.state.st}`);
    if (res.state.rejections !== cur.state.rejections) {
      set.push("--set-metadata", `${META_REJECTIONS}=${res.state.rejections}`);
    }
    if (res.state.wh !== cur.state.wh) set.push("--set-metadata", `${META_WH}=${res.state.wh}`);
    if (name === "accept") {
      set.push(
        "--set-metadata",
        `${META_ACCEPTED_AT}=${this.#clock().toISOString()}`,
        "-s",
        "closed",
      );
    }
    if (name === "withdraw_accept") {
      // the acceptance is withdrawn: the request task is open again, `accepted_at` is cleared (the
      // accept stays in L1 as the request_decided accept before the request_decided withdraw)
      set.push("--unset-metadata", META_ACCEPTED_AT, "-s", "open");
    }
    if (set.length > 0) {
      const w = await this.#run(
        ["update", id, "--if-status", issue.status, ...set],
        this.#dir,
        this.#session,
      );
      if (w.code === 13) {
        return { ok: false, reason: `request ${id} changed concurrently; nothing was written` };
      }
      if (w.code !== 0) throw new Error(`bd update failed (exit ${w.code}): ${w.stderr.trim()}`);
    }

    const after = await this.get(id);
    if (!after) throw new InvariantError(id, [], "request vanished after write");
    const same = JSON.stringify(after.state) === JSON.stringify(res.state);
    if (!after.valid || !same || after.createdBy !== cur.createdBy) {
      throw new InvariantError(
        id,
        violatedInvariants(after.state),
        after.valid ? "fields differ from the model result" : after.problems.join("; "),
      );
    }
    return { ok: true, view: after };
  }

  /**
   * The request a task belongs to (bt-rcq.31): the `request_ref` of the task, else of its parent
   * (the children a PLAN makes under a linked EPIC), or null. Read only.
   */
  async requestOfTask(taskId: string): Promise<string | null> {
    let cur = await this.#issue(taskId);
    for (let depth = 0; cur && depth < 8; depth++) {
      const ref = cur.metadata[META_REQUEST_REF];
      if (typeof ref === "string" && ref !== "") return ref;
      cur = cur.parent ? await this.#issue(cur.parent) : null;
    }
    return null;
  }

  /** Every descendant of a task (children, their children, ...), closed ones included. */
  async #descendants(rootId: string): Promise<BeadsIssue[]> {
    const out: BeadsIssue[] = [];
    const seen = new Set([rootId]);
    let level = [rootId];
    for (let depth = 0; level.length > 0 && depth < 8; depth++) {
      const next: string[] = [];
      for (const p of level) {
        const kids = parseListIds(
          await this.#bdOk(["list", "--parent", p, "--all", "--limit", "0"]),
        ).filter((k) => !seen.has(k));
        if (kids.length === 0) continue;
        for (const k of kids) seen.add(k);
        const shown = parseShow(await this.#bdOk(["show", ...kids]));
        out.push(...shown);
        next.push(...shown.map((i) => i.id));
      }
      level = next;
    }
    return out;
  }

  /**
   * The tasks that carry a request out: those linked to it (`request_ref` on the task) and every
   * descendant of them (the children a PLAN makes under a linked EPIC), closed ones included.
   */
  async linkedTasks(id: string): Promise<Array<{ id: string; status: string }>> {
    const ids = parseListIds(
      await this.#bdOk([
        "list",
        "--metadata-field",
        `${META_REQUEST_REF}=${id}`,
        "--all",
        "--limit",
        "0",
      ]),
    );
    if (ids.length === 0) return [];
    const found = new Map<string, string>();
    for (
      const i of parseShow(await this.#bdOk(["show", ...ids]))
        .filter((i) => i.metadata[META_REQUEST_REF] === id)
    ) {
      found.set(i.id, i.status);
      for (const d of await this.#descendants(i.id)) found.set(d.id, d.status);
    }
    return [...found].map(([taskId, status]) => ({ id: taskId, status }));
  }

  /**
   * Plan a received request: link the tasks that carry it out (`request_ref` on each) and move the
   * request Received -> Planned. A task of another request (its own or inherited), a request, a
   * gate or a closed task is refused by the checks, before anything is written. The links are then
   * written one by one: a failure part way leaves the earlier ones, and running the same plan again
   * finishes it (idempotent).
   */
  async plan(id: string, taskIds: string[]): Promise<RequestOutcome> {
    const cur = await this.get(id);
    if (!cur) return { ok: false, reason: `request ${id} not found` };
    if (!cur.valid) {
      return { ok: false, reason: `${id} is not a valid request (${cur.problems.join("; ")})` };
    }
    if (taskIds.length === 0) return { ok: false, reason: "a plan names at least one task" };
    if (new Set(taskIds).size !== taskIds.length) {
      return { ok: false, reason: "a task is named twice" };
    }
    // A Rejected request is planned again (the model's `replan`) with the new work that answers
    // the rejection; its earlier tasks stay linked and closed.
    if (cur.state.st !== "Received" && cur.state.st !== "Planned" && cur.state.st !== "Rejected") {
      return { ok: false, reason: `plan: request is ${cur.state.st}, needs Received or Rejected` };
    }
    const issues: BeadsIssue[] = [];
    for (const t of taskIds) {
      const i = await this.#issue(t);
      if (!i) return { ok: false, reason: `task ${t} not found` };
      if (i.labels.includes(LABEL_REQUEST) || i.type === "gate" || i.labels.includes("gate")) {
        return { ok: false, reason: `${t} is a request or a gate, not work` };
      }
      if (i.status === "closed") return { ok: false, reason: `task ${t} is closed` };
      // its own ref, else the one it inherits from an ancestor
      const ref = await this.requestOfTask(t);
      if (ref !== null && ref !== id) {
        return { ok: false, reason: `task ${t} already belongs to request ${ref}` };
      }
      // ... and none of its descendants may be linked to another request (they would drive both)
      for (const d of await this.#descendants(t)) {
        const dref = d.metadata[META_REQUEST_REF];
        if (typeof dref === "string" && dref !== "" && dref !== id) {
          return { ok: false, reason: `${d.id} under ${t} already belongs to request ${dref}` };
        }
      }
      issues.push(i);
    }
    for (const i of issues) {
      if (i.metadata[META_REQUEST_REF] === id) continue;
      const w = await this.#run(
        ["update", i.id, "--if-status", i.status, "--set-metadata", `${META_REQUEST_REF}=${id}`],
        this.#dir,
        this.#session,
      );
      if (w.code === 13) return { ok: false, reason: `task ${i.id} changed concurrently` };
      if (w.code !== 0) throw new Error(`bd update failed (exit ${w.code}): ${w.stderr.trim()}`);
    }
    if (cur.state.st === "Planned") return { ok: true, view: cur };
    return await this.apply(id, cur.state.st === "Rejected" ? "replan" : "plan");
  }

  /**
   * The transitions that follow from the tasks alone (no judgment): a Planned request whose linked
   * task has left `open` starts work; a Working request whose linked tasks are all closed is
   * submitted for acceptance. Idempotent; returns the request's state after, or null when it is
   * not a valid request or has no linked task. Two callers (a `tick` and a `next`) may race: each
   * `apply` re-reads the state and the model refuses a transition from a state that has moved, so
   * a stale caller writes nothing; only the narrow window noted at the top of this file remains.
   */
  async advance(
    id: string,
    onStep?: (name: "start_work" | "submit") => Promise<void> | void,
  ): Promise<RequestView | null> {
    let view = await this.get(id);
    if (!view || !view.valid) return null;
    if (view.state.st !== "Planned" && view.state.st !== "Working") return view;
    const linked = await this.linkedTasks(id);
    if (linked.length === 0) return view;
    // work has begun when a task is past `open` but not closed (a task closed from an earlier plan
    // does not start the new one); all of them closed is work done, however fast
    const begun = linked.some((t) => t.status !== "open" && t.status !== "closed") ||
      linked.every((t) => t.status === "closed");
    if (view.state.st === "Planned" && begun) {
      const o = await this.apply(id, "start_work");
      if (!o.ok) return view;
      view = o.view;
      await onStep?.("start_work");
    }
    if (view.state.st === "Working" && linked.every((t) => t.status === "closed")) {
      const o = await this.apply(id, "submit");
      if (o.ok) {
        view = o.view;
        await onStep?.("submit");
      }
    }
    return view;
  }

  /**
   * Add or change free notes (`request_note_*`). Anything else is refused: the fixed fields
   * (also when the value is unchanged but the key is present in a changing write), the model's
   * own keys, and every other key.
   */
  async update(id: string, patch: { metadata: Record<string, string> }): Promise<RequestOutcome> {
    const issue = await this.#issue(id);
    if (!issue) return { ok: false, reason: `request ${id} not found` };
    const cur = await toView(issue);
    if (!cur.valid) {
      return { ok: false, reason: `${id} is not a valid request (${cur.problems.join("; ")})` };
    }
    const set: string[] = [];
    for (const [k, v] of Object.entries(patch.metadata)) {
      if (FIXED_KEYS.includes(k)) {
        if (String(issue.metadata[k]) === v) continue; // writing the same value changes nothing
        return { ok: false, reason: `${k} is a fixed field of the request and cannot change` };
      }
      if (MODEL_KEYS.includes(k)) {
        return { ok: false, reason: `${k} changes only through a request transition` };
      }
      if (!k.startsWith(FREE_PREFIX)) {
        return { ok: false, reason: `${k} is not writable (only ${FREE_PREFIX}* notes)` };
      }
      set.push("--set-metadata", `${k}=${v}`);
    }
    if (set.length > 0) {
      const w = await this.#run(
        ["update", id, "--if-status", issue.status, ...set],
        this.#dir,
        this.#session,
      );
      if (w.code !== 0) throw new Error(`bd update failed (exit ${w.code}): ${w.stderr.trim()}`);
    }
    const after = await this.get(id);
    if (!after || !after.valid || JSON.stringify(after.state) !== JSON.stringify(cur.state)) {
      throw new InvariantError(id, [], "request changed beyond the notes");
    }
    return { ok: true, view: after };
  }
}

async function fixedHash(criteria: string, due: string): Promise<string> {
  return await sha256Hex(new TextEncoder().encode(JSON.stringify([criteria, due])));
}

const num = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 2 ? n : undefined;
};

/** Beads issue -> request view; never throws on a malformed task, it reports `problems`. */
export async function toView(issue: BeadsIssue): Promise<RequestView> {
  const m = issue.metadata;
  const problems: string[] = [];
  if (!issue.labels.includes(LABEL_REQUEST)) problems.push("no `request` label");
  const criteria = typeof m[META_CRITERIA] === "string" ? m[META_CRITERIA] as string : undefined;
  const due = typeof m[META_DUE] === "string" ? m[META_DUE] as string : undefined;
  if (criteria === undefined) problems.push(`${META_CRITERIA} missing`);
  if (due === undefined) problems.push(`${META_DUE} missing`);
  const createdBy = typeof m[META_CREATED_BY] === "string" ? m[META_CREATED_BY] as string : "";
  if (!/^RECEIVE:.+/.test(createdBy)) problems.push("not created by RECEIVE");
  if (criteria !== undefined && due !== undefined) {
    if (m[META_FIXED_HASH] !== await fixedHash(criteria, due)) {
      problems.push("fixed fields do not match their hash (edited outside baton)");
    }
  }
  const st = m[META_STATE];
  if (!isRequestStatus(st) || st === "NoReq") problems.push(`${META_STATE} is not a request state`);
  const rejections = num(m[META_REJECTIONS]);
  const wh = num(m[META_WH]);
  if (rejections === undefined) problems.push(`${META_REJECTIONS} invalid`);
  if (wh === undefined) problems.push(`${META_WH} invalid`);
  const state: RequestState<string, string> = {
    st: isRequestStatus(st) ? st : "NoReq",
    crit: criteria ?? "",
    due: due ?? "",
    rejections: rejections ?? 0,
    wh: wh ?? 0,
    received: /^RECEIVE:.+/.test(createdBy),
  };
  if (problems.length === 0) {
    const inv = violatedInvariants(state);
    if (inv.length) problems.push(`violates ${inv.join(",")}`);
  }
  return {
    id: issue.id,
    title: issue.title,
    valid: problems.length === 0,
    problems,
    state,
    createdBy,
    acceptedAt: typeof m[META_ACCEPTED_AT] === "string" ? m[META_ACCEPTED_AT] as string : undefined,
    beadsStatus: issue.status,
  };
}
