// Shared fakes for the dispatch tests: a fake runtime (no Herdr), an in-memory task store and a
// CLI context builder. Nothing here touches a real session or the shell's beads database.

import { type CliContext, run } from "../src/cli/main.ts";
import type { Status } from "../src/core/task.ts";
import { INIT } from "../src/core/task.ts";
import { type SessionRecord, SessionRegistry } from "../src/log/sessions.ts";
import {
  type CreateResult,
  type RuntimeAdapter,
  type RuntimeState,
  type SendResult,
  type SessionSpec,
} from "../src/runtime/port.ts";
import type { ApplyOutcome, DispatchTask, TaskStore, TaskView } from "../src/store/port.ts";
import type { AuditSummary } from "../src/audit/audit.ts";

export class FakeRuntime implements RuntimeAdapter {
  states = new Map<string, RuntimeState>();
  notifies: string[] = [];
  created: SessionSpec[] = [];
  failCreate = false;
  /** The result of delivering the first prompt of a created session. */
  promptResult: SendResult = "delivered";
  /** The text of the prompt file each created session was given. */
  promptTexts = new Map<string, string>();
  /** State a freshly created session starts in (idle: ready for a notify at once). */
  createdState: RuntimeState = "idle";
  /** Like the real adapter: create of a registered live session answers `none` (no re-delivery). */
  idempotentCreate = false;
  /** Runs inside create (a test advances its clock here, as the real create takes time). */
  onCreate?: () => void;
  constructor(readonly registry: SessionRegistry) {}

  async create(spec: SessionSpec): Promise<CreateResult> {
    if (this.failCreate) throw new Error("herdr create failed");
    this.created.push(spec);
    this.onCreate?.();
    const prior = this.idempotentCreate ? await this.registry.get(spec.id) : null;
    if (prior) return { record: prior, prompt: "none" };
    const record: SessionRecord = {
      id: spec.id,
      runtime: "fake",
      handle: `h-${spec.id}`,
      cwd: spec.cwd,
      env: spec.env,
      model: spec.model,
      agent_definition: spec.agent_definition,
      role: spec.role,
      state: "starting",
    };
    await this.registry.upsert(record);
    this.states.set(record.handle, this.createdState);
    this.promptTexts.set(spec.id, spec.promptFile ? await Deno.readTextFile(spec.promptFile) : "");
    return { record, prompt: spec.promptFile ? this.promptResult : "none" };
  }
  state(handle: string): Promise<RuntimeState> {
    return Promise.resolve(this.states.get(handle) ?? "absent");
  }
  /** What `notify` answers (a test sets `busy_timeout` to make every notify fail). */
  notifyResult: SendResult = "delivered";
  notify(handle: string): Promise<SendResult> {
    if (this.notifyResult !== "delivered") return Promise.resolve(this.notifyResult);
    if (this.states.get(handle) !== "idle") return Promise.resolve("busy_timeout");
    this.notifies.push(handle);
    return Promise.resolve("delivered");
  }
  send(): Promise<SendResult> {
    throw new Error("not used");
  }
  /** Handles (or ids) whose adapter resume throws (the session stays absent). */
  resumeFails = new Set<string>();
  /** Every adapter resume that was attempted (failures included), by session id. */
  resumes: string[] = [];
  /** The state a resumed session starts in. */
  resumedState: RuntimeState = "idle";
  async resume(target: string | SessionRecord): Promise<SessionRecord> {
    const rec = typeof target === "string"
      ? (await this.registry.list()).find((r) => r.id === target || r.handle === target)
      : target;
    if (!rec) throw new Error("resume: no session record for that handle");
    this.resumes.push(rec.id);
    if (this.resumeFails.has(rec.handle) || this.resumeFails.has(rec.id)) {
      throw new Error("herdr resume failed");
    }
    const s = this.states.get(rec.handle) ?? "absent";
    if (s !== "absent" && s !== "exited") throw new Error(`resume: the old handle is still ${s}`);
    // like the real adapter: L6 says `resuming` for the restarted session
    const out: SessionRecord = { ...rec, state: "resuming" };
    await this.registry.upsert(out);
    this.states.set(rec.handle, this.resumedState);
    return out;
  }
  /** Handles whose adapter stop throws (the session is still there). */
  stopFails = new Set<string>();
  /** Every adapter stop that succeeded, in order. */
  stops: string[] = [];
  /** Every adapter stop that was attempted (failures included). */
  stopCalls: string[] = [];
  stop(handle: string): Promise<void> {
    this.stopCalls.push(handle);
    if (this.stopFails.has(handle)) return Promise.reject(new Error("herdr stop failed"));
    this.states.set(handle, "absent");
    this.stops.push(handle);
    return Promise.resolve();
  }
}

/** In-memory tasks implementing the worker flow and the dispatch reads and handoff. */
export class FakeStore {
  tasks = new Map<string, DispatchTask>();
  /** Parked tasks: id -> who `wake_to` names (the assignee is cleared). */
  /** Tasks whose `release` the fake refuses. */
  releaseFails = new Set<string>();
  wakeTo = new Map<string, "User" | "AgentA" | "AgentB" | "Orch">();
  add(t: Partial<DispatchTask> & { id: string }): DispatchTask {
    const full: DispatchTask = {
      title: t.id,
      type: "task",
      status: "Open",
      holder: "none",
      assignee: "",
      labels: [],
      openBlockers: [],
      chain: [],
      ...t,
    };
    this.tasks.set(full.id, full);
    return full;
  }
  setStatus(id: string, status: Status) {
    this.tasks.get(id)!.status = status;
  }
  /** Task id -> the session its `defer` parked it for (assignee cleared, `wake_to` = that session). */
  parkedFor = new Map<string, string>();
  /** EPIC ownership: child id -> its epic, a child's `external_ref`, plan mark and `blocks` ids. */
  parentOf = new Map<string, string>();
  externalRefs = new Map<string, string>();
  planMarks = new Map<string, string>();
  blockersOf = new Map<string, string[]>();
  /** `createChild` calls that were made, and the call number (1-based) that throws, if any. */
  createCalls = 0;
  createFailsAt: number | undefined;
  listChildrenFails = false;
  /** `addBlocker` / `markPlanned` call counters and the call number (1-based) that throws. */
  blockerCalls = 0;
  blockerFailsAt: number | undefined;
  markCalls = 0;
  markFailsAt: number | undefined;
  /** Add a child task of `epic` (closed or open). */
  addChild(epic: string, id: string, o: Partial<DispatchTask> & { ref?: string } = {}) {
    const { ref, ...rest } = o;
    this.add({ id, ...rest });
    this.parentOf.set(id, epic);
    if (ref) this.externalRefs.set(id, ref);
  }
  /** A store view for one acting session. */
  forSession(session: string): TaskStore {
    const view = (t: DispatchTask): TaskView => ({
      id: t.id,
      title: t.title,
      state: {
        ...INIT,
        status: t.status,
        assignee: t.assignee === session ? "AgentA" : t.assignee ? "AgentB" : "NoOne",
        started: t.status === "InProgress",
        wake_to: this.parkedFor.get(t.id) === session
          ? "AgentA"
          : (this.wakeTo.get(t.id) ?? "NoOne"),
      },
      openBlockers: t.openBlockers,
      ...(t.type && t.type !== "task" ? { type: t.type } : {}),
    });
    return {
      listChildren: (epic) => {
        if (this.listChildrenFails) return Promise.reject(new Error("bd list failed"));
        if (!this.tasks.has(epic)) return Promise.resolve(null);
        return Promise.resolve(
          [...this.tasks.values()].filter((t) => this.parentOf.get(t.id) === epic).map((t) => ({
            id: t.id,
            status: t.status === "Closed" ? "closed" : "open",
            closed: t.status === "Closed",
            ...(this.externalRefs.has(t.id) ? { externalRef: this.externalRefs.get(t.id) } : {}),
            ...(this.planMarks.has(t.id)
              ? { plan: this.planMarks.get(t.id), planned: t.planned === true }
              : {}),
            blockers: this.blockersOf.get(t.id) ?? [],
            assignee: t.assignee,
            labels: t.labels,
          })).sort((a, b) => (a.id < b.id ? -1 : 1)),
        );
      },
      createChild: (epic, spec) => {
        this.createCalls++;
        if (this.createFailsAt === this.createCalls) {
          return Promise.reject(new Error("bd create failed"));
        }
        const id = `${epic}.${[...this.parentOf.values()].filter((p) => p === epic).length + 1}`;
        // pending: not dispatchable (`planned` unset) until markPlanned
        this.addChild(epic, id, { title: spec.title, labels: spec.labels ?? [] });
        this.planMarks.set(id, spec.plan);
        return Promise.resolve(id);
      },
      markPlanned: (id, mark) => {
        if (this.markFailsAt !== undefined && ++this.markCalls === this.markFailsAt) {
          return Promise.reject(new Error("bd update failed"));
        }
        this.tasks.get(id)!.planned = true;
        this.planMarks.set(id, mark);
        return Promise.resolve();
      },
      addBlocker: (child, blocker) => {
        this.blockerCalls++;
        if (this.blockerFailsAt === this.blockerCalls) {
          return Promise.reject(new Error("bd dep add failed"));
        }
        const cur = this.blockersOf.get(child) ?? [];
        if (!cur.includes(blocker)) this.blockersOf.set(child, [...cur, blocker]);
        const t = this.tasks.get(child)!;
        if (this.tasks.get(blocker)?.status !== "Closed" && !t.openBlockers.includes(blocker)) {
          t.openBlockers = [...t.openBlockers, blocker];
        }
        return Promise.resolve();
      },
      listSessionTasks: () =>
        Promise.resolve(
          [...this.tasks.values()].filter((t) =>
            t.status !== "Closed" &&
            (t.assignee === session || (t.assignee === "" && this.parkedFor.get(t.id) === session))
          ).map(view),
        ),
      getTask: (id) => Promise.resolve(this.tasks.has(id) ? view(this.tasks.get(id)!) : null),
      apply: (id, action): Promise<ApplyOutcome> => {
        const t = this.tasks.get(id);
        if (!t) return Promise.resolve({ ok: false, reason: "not found" });
        if (action.name === "handoff") {
          if (t.status !== "Open" || t.assignee !== "") {
            return Promise.resolve({ ok: false, reason: "handoff: not open and unassigned" });
          }
          t.status = "Hooked";
          t.assignee = session;
          t.holder = "worker";
        } else if (action.name === "close") {
          t.status = "Closed";
        } else if (action.name === "start") {
          t.status = "InProgress";
        } else if (action.name === "unblock") {
          if (t.status !== "Blocked") return Promise.resolve({ ok: false, reason: "not blocked" });
          if (t.openBlockers.length > 0) {
            return Promise.resolve({ ok: false, reason: "unblock: a blocker is still open" });
          }
          t.status = t.assignee === "" ? "Open" : "Hooked";
        } else if (action.name === "release") {
          if (this.releaseFails.has(id)) {
            return Promise.resolve({ ok: false, reason: "release: store refused" });
          }
          if (t.assignee === "") return Promise.resolve({ ok: false, reason: "release: not held" });
          if (t.status !== "Blocked" && t.status !== "Deferred") t.status = "Open";
          t.assignee = "";
          t.holder = "none";
        } else {
          return Promise.resolve({ ok: false, reason: `${action.name} unsupported in the fake` });
        }
        return Promise.resolve({ ok: true, view: view(t) });
      },
      listUnassignedOpen: () =>
        Promise.resolve(
          [...this.tasks.values()].filter((t) =>
            (t.status === "Open" || t.status === "Blocked") && t.assignee === ""
          ),
        ),
      getDispatchTask: (id) => {
        const t = this.tasks.get(id);
        const parent = this.parentOf.get(id);
        const p = parent === undefined ? undefined : this.tasks.get(parent);
        // a child the fake created through `createChild` gets its chain from its parent, like bd
        if (t && p && t.chain.length === 0) {
          return Promise.resolve({
            ...t,
            chain: [{
              id: p.id,
              type: p.type,
              status: p.status,
              holder: p.holder,
              assignee: p.assignee,
              labels: p.labels,
            }],
          });
        }
        return Promise.resolve(t ?? null);
      },
    };
  }
}

export interface Harness {
  stateDir: string;
  beadsDir: string;
  ctx: CliContext;
  lines: string[];
  errs: string[];
  /** Run a printed `baton ...` line the way the agent would (it already carries its dirs). */
  exec(line: string): Promise<{ code: number; lines: string[]; errs: string[] }>;
  cli(...args: string[]): Promise<{ code: number; lines: string[]; errs: string[] }>;
}

export function harness(o: {
  stateDir: string;
  beadsDir: string;
  makeStore: CliContext["makeStore"];
  runtime?: RuntimeAdapter;
}): Harness {
  let tick = 0;
  let ids = 0;
  const h: Harness = {
    stateDir: o.stateDir,
    beadsDir: o.beadsDir,
    lines: [],
    errs: [],
    ctx: undefined as unknown as CliContext,
    exec: undefined as unknown as Harness["exec"],
    cli: undefined as unknown as Harness["cli"],
  };
  h.ctx = {
    out: (l) => h.lines.push(l),
    err: (l) => h.errs.push(l),
    env: (n) => (n === "BD_HUMAN" ? "test-human" : undefined),
    // 15 s per call keeps usage.json readings fresh and ordering strict
    clock: () => new Date(Date.UTC(2026, 11, 2, 10, 0, 0) + 1000 * tick++),
    newId: () => `a-${++ids}`,
    makeStore: o.makeStore,
    makeRuntime: o.runtime ? () => o.runtime! : undefined,
    cwd: () => "/work/project",
    runAudit: () => Promise.resolve({} as AuditSummary),
  };
  h.cli = async (...args) => {
    h.lines = [];
    h.errs = [];
    const code = await run([...args, "--beads-dir", o.beadsDir, "--state-dir", o.stateDir], h.ctx);
    return { code, lines: [...h.lines], errs: [...h.errs] };
  };
  h.exec = async (line) => {
    const [bin, ...args] = line.split(" ").map((s) => s.replace(/^'|'$/g, ""));
    if (bin !== "baton") throw new Error(`not a baton line: ${line}`);
    h.lines = [];
    h.errs = [];
    const code = await run(args, h.ctx);
    return { code, lines: [...h.lines], errs: [...h.errs] };
  };
  return h;
}

export interface Printed {
  id: string;
  kind: string;
  task: string | null;
  detail: string | null;
  commands: string[];
  accepts: string[];
  done: string | null;
}

export const lastJson = (lines: string[]): Printed => JSON.parse(lines[lines.length - 1]);
