// L1 action log (spec §1): `actions.jsonl`, append-only, written only by the
// baton CLI. One JSON object per line. A record is never rewritten: an action
// is an `issued` event, later followed by `started`, `done` and `exec` events
// that reference its id. The clock and the id source are injected, so tests
// need no wall-clock timing.

import type { ActionKind } from "../core/actions.ts";
import { type GateClosedEvent, JUDGE_NO_ANSWER } from "../core/review.ts";
import { forbiddenReason } from "../core/sanitize.ts";
import type { UsageReading } from "../dispatch/types.ts";
import { acquireDirLock } from "./lock.ts";
import { writeAll } from "./write_all.ts";

export type Clock = () => Date;

/** Written (on its own line) right after an unterminated torn tail, when the next append finds one. */
const TORN_MARKER = "torn_tail_terminated";

export interface IssuedEvent {
  type: "issued";
  id: string;
  role: string;
  session: string;
  task?: string;
  request?: string;
  kind: ActionKind;
  /** The WAIT source or STOP reason, when the kind has one. */
  detail?: string;
  commands: string[];
  accepts: string[];
  /** Input snapshot (the view `decide()` saw); L4/L5 join in later children. */
  input: unknown;
  /** Ids of the user inputs (human turn keys) this action references (R15). */
  refs?: string[];
  issued_at: string;
}

export interface StartedEvent {
  type: "started";
  id: string;
  started_at: string;
}

export type DoneBy = "agent" | "baton";

export interface DoneEvent {
  type: "done";
  id: string;
  done_at: string;
  /** Agent-supplied value. */
  result: string;
  /**
   * Who closed it: the session with `baton done` (`agent`), or baton itself (superseded, a rule
   * settled it, ...). Absent on records written before this field existed.
   */
  by?: DoneBy;
}

/** A state-changing command baton itself executed on behalf of an action. */
export interface ExecEvent {
  type: "exec";
  /** The open action it ran under, if any. */
  id: string | null;
  session: string;
  command: string;
  at: string;
  ok: boolean;
  detail?: string;
}

/**
 * A text baton delivered to a session (`send`, `notify`, dispatch prompt): spec §1 L1 "delivery
 * record". `text_hash` is the sha256 hex of the trimmed text; the audit matches human turns
 * against it. `decision_key` and `input` are set by `tick` for a notify: the key makes a notify
 * idempotent, the input snapshot is what R14 compares.
 */
export interface DeliveryEvent {
  type: "delivery";
  id: string;
  session: string;
  channel: "notify" | "send" | "dispatch";
  text_hash: string;
  delivered_at: string;
  decision?: string;
  decision_key?: string;
  input?: unknown;
}

/**
 * Stall origin bookkeeping for R6, written by `tick`. `open`: `since` is the first instant a CAN
 * action existed while the session was not executing one. `close`: the stall ended, either
 * because an action started (`started_at`, `action`) or because the CAN action went away
 * (`resolved: "cleared"`).
 */
export interface StallEvent {
  type: "stall";
  session: string;
  phase: "open" | "close";
  at: string;
  since: string;
  action?: string;
  started_at?: string;
  resolved?: "started" | "cleared";
}

/**
 * L4 (spec §3.1): the adapter `state` of one registered session, one record per session per `tick`.
 * `not_read` says why no state was read (the session is gone in L6, or has no adapter handle), so
 * a missing reading is visible and not silent.
 */
export interface RuntimeStateEvent {
  type: "runtime";
  session: string;
  state: string;
  reason?: string;
  at: string;
}

/**
 * L5 (spec §3.1): the harness usage figures seen by one `next` or `tick`. Either the figures, or
 * `unknown` with the reason, so a missing source is a visible record and not a silence.
 */
export interface UsageEvent {
  type: "usage";
  source: "next" | "tick";
  known: boolean;
  week_share?: number;
  five_hour_share?: number;
  observed_at?: string;
  reason?: string;
  at: string;
}

/**
 * The classification a RECEIVE `done` carried (spec §3.3). Written for every RECEIVE, so a later
 * correction to another kind is visible (R10b misclassification input). `turn` is the audit key
 * of the human turn; `request` is the request task a `new_request` created.
 */
export interface ReceiveClassEvent {
  type: "receive_class";
  action: string;
  session: string;
  turn: string;
  token: string;
  request?: string;
  at: string;
}

/** `answer:<gate>` / `comment:<task>`: only the reference, so audit and R15 see the turn handled. */
export interface ReceiveRefEvent {
  type: "receive_ref";
  action: string;
  session: string;
  turn: string;
  ref_kind: "answer" | "comment";
  target: string;
  at: string;
}

/** `other`: the turn needs an ASK, which is not implemented yet. Never a silent drop. */
export interface ReceiveOtherEvent {
  type: "receive_other";
  action: string;
  session: string;
  turn: string;
  at: string;
}

/**
 * One decision rule store lookup (spec §3.1, §3.5 step 1; R4 reads these). Written for every
 * lookup that gates a decision, hit or miss. `kind` is the decision kind name; `rule` is the id
 * of the active rule when `hit`.
 */
export interface PrecedentEvent {
  type: "precedent";
  session: string;
  action: string | null;
  key: string;
  kind: string;
  hit: boolean;
  rule?: string;
  at: string;
}

/**
 * One Jev classification call that was not `off` (spec §3.5 step 4). `facts_hash` is the sha256 of
 * the sanitized facts the port saw (never the facts); `note` says why a call became `pass`.
 */
export interface JevEvent {
  type: "jev";
  session: string;
  kind: string;
  key: string;
  facts_hash: string;
  score?: number;
  verdict: "yes" | "no" | "pass" | "unavailable";
  thresholds?: { lower: number; upper: number };
  note?: string;
  at: string;
}

/** A scene field value: flat primitives only (the precedent key is canonical JSON of them). */
export type SceneFieldValue = string | number | boolean | null;

/**
 * A decision scene a component recorded for the ladder (spec §3.5, src/rules/ladder.ts). `kind` is
 * a decision kind NAME; `scene` the fixed fields that identify it (with the kind they make the
 * precedent key); `facts` the short sanitized snippets `next` prints for the judgment; `answers`
 * the closed answer set (2..8 tokens). `jev_map` says which answer a Jev yes / no stands for (both
 * must be answers, else Jev is not asked). A scene is unrouted until a `scene_routed` event, a done
 * `WORK judge` with an answer or a done ASK exists for it.
 */
export interface SceneEvent {
  type: "scene";
  id: string;
  /** The orchestrator session whose `next` routes the scene. */
  session: string;
  kind: string;
  scene: Record<string, SceneFieldValue>;
  facts: Record<string, string>;
  answers: string[];
  jev_map?: { yes: string; no: string };
  at: string;
}

/** Who routed a scene, and to what outcome. `gate`: handed to a human gate (the answer is the gate's). */
export interface SceneRoutedEvent {
  type: "scene_routed";
  scene: string;
  session: string;
  by: "rule" | "jev" | "llm" | "gate";
  outcome?: string;
  /** The rule id, when `by` is `rule`. */
  rule?: string;
  /** The gate id, when `by` is `gate`. */
  gate?: string;
  /** The action that routed it (the `WORK judge` or the ASK), when one did. */
  action?: string;
  at: string;
}

/**
 * The day start's S8 hands the work of a predecessor orchestrator session over to the session that
 * runs the new day: from now on `to` owns everything the ordinary flow filters by `from` (reviews,
 * `other` turns, scenes, human turns, the gate closures). One event per (from, to, record); the
 * ownership fold is `adoptedSessions` (src/log/adopt.ts).
 */
export interface SessionAdoptEvent {
  type: "session_adopt";
  from: string;
  to: string;
  /** The day-start record under which S8 wrote it. */
  record: string;
  at: string;
}

export type LogEvent =
  | SessionAdoptEvent
  | SceneEvent
  | SceneRoutedEvent
  | JevEvent
  | GateClosedEvent
  | IssuedEvent
  | StartedEvent
  | DoneEvent
  | ExecEvent
  | DeliveryEvent
  | StallEvent
  | RuntimeStateEvent
  | UsageEvent
  | ReceiveClassEvent
  | ReceiveRefEvent
  | ReceiveOtherEvent
  | PrecedentEvent;

/** Results a `WORK judge` or an ASK is closed with that are not answers of the closed set. */
export const RESERVED_ANSWERS: readonly string[] = [...JUDGE_NO_ANSWER, "question"];

export const SCENE_LIMITS = {
  id: 64,
  fields: 16,
  fieldName: 64,
  fieldValue: 200,
  facts: 16,
  factName: 64,
  factValue: 300,
  answers: [2, 8],
  answerToken: 32,
} as const;

const SCENE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const KIND_NAME = /^[a-z][a-z0-9_]*$/;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const ANSWER_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const hasControl = (s: string) => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
};

/**
 * Shape, size and secrecy problems of a scene event body (empty = fine). Pure. Kind-aware checks
 * (an approval kind's answers, the key length) live next to the kind table (src/request/scene.ts):
 * this log imports nothing from src/rules.
 */
export function sceneProblems(e: Omit<SceneEvent, "type" | "at">): string[] {
  const p: string[] = [];
  const isRec = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (typeof e.id !== "string" || e.id.length > SCENE_LIMITS.id || !SCENE_ID.test(e.id)) {
    p.push("id must be 1-64 letters, digits, '.', '_' or '-'");
  }
  if (typeof e.session !== "string" || !SESSION.test(e.session)) p.push("bad session name");
  if (typeof e.kind !== "string" || e.kind.length > 64 || !KIND_NAME.test(e.kind)) {
    p.push("kind must be a decision kind name (lowercase letters, digits, underscore)");
  }
  if (!isRec(e.scene)) p.push("scene must be an object of fixed fields");
  else {
    const names = Object.keys(e.scene);
    if (names.length > SCENE_LIMITS.fields) p.push("too many scene fields");
    for (const n of names) {
      const v = e.scene[n];
      if (n.length > SCENE_LIMITS.fieldName || !FIELD_NAME.test(n)) {
        p.push(`bad scene field name ${n}`);
      }
      if (typeof v === "string") {
        if (v.length > SCENE_LIMITS.fieldValue) p.push(`scene field ${n} is too long`);
        else if (hasControl(v)) p.push(`scene field ${n} has control characters`);
        else {
          const bad = forbiddenReason(v);
          if (bad) p.push(`scene field ${n} ${bad}`);
        }
      } else if (
        !(v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)))
      ) p.push(`scene field ${n} must be a string, finite number, boolean or null`);
    }
  }
  if (!isRec(e.facts)) p.push("facts must be an object of short strings");
  else {
    const names = Object.keys(e.facts);
    if (names.length > SCENE_LIMITS.facts) p.push("too many facts");
    for (const n of names) {
      const v = e.facts[n];
      if (n.length > SCENE_LIMITS.factName || forbiddenReason(n)) p.push(`bad fact name ${n}`);
      if (typeof v !== "string") p.push(`fact ${n} must be a string`);
      else if (v.length > SCENE_LIMITS.factValue) p.push(`fact ${n} is longer than 300`);
      else if (hasControl(v.replace(/[\r\n\t]/g, " "))) p.push(`fact ${n} has control characters`);
      else {
        const bad = forbiddenReason(v);
        if (bad) p.push(`fact ${n} ${bad}`);
      }
    }
  }
  const a = e.answers;
  if (!Array.isArray(a) || a.some((t) => typeof t !== "string")) {
    p.push("answers must be an array of tokens");
  } else {
    if (a.length < SCENE_LIMITS.answers[0] || a.length > SCENE_LIMITS.answers[1]) {
      p.push("answers must hold 2 to 8 tokens");
    }
    if (new Set(a).size !== a.length) p.push("answer tokens must be unique");
    for (const t of a) {
      if (t.length > SCENE_LIMITS.answerToken || !ANSWER_TOKEN.test(t)) {
        p.push(`bad answer token ${JSON.stringify(t)}`);
      } else if (RESERVED_ANSWERS.includes(t)) p.push(`answer token ${t} is reserved`);
    }
    if (e.jev_map !== undefined) {
      const m = e.jev_map as { yes?: unknown; no?: unknown };
      if (
        !isRec(m) || typeof m.yes !== "string" || typeof m.no !== "string" ||
        !a.includes(m.yes) || !a.includes(m.no) || m.yes === m.no
      ) p.push("jev_map must map yes and no to two different answers of the set");
    }
  }
  return p;
}

/** An action as folded from its events. */
export interface ActionRecord extends Omit<IssuedEvent, "type"> {
  started_at?: string;
  done_at?: string;
  result?: string;
  done_by?: DoneBy;
}

export class ActionLog {
  readonly #path: string;
  readonly #clock: Clock;

  constructor(path: string, clock: Clock) {
    this.#path = path;
    this.#clock = clock;
  }

  now(): string {
    return this.#clock().toISOString();
  }

  async #append(ev: LogEvent): Promise<void> {
    const dir = this.#path.slice(0, Math.max(this.#path.lastIndexOf("/"), 0));
    if (dir) await Deno.mkdir(dir, { recursive: true });
    // One write call of one whole line on an O_APPEND handle: lines never interleave.
    const f = await Deno.open(this.#path, { append: true, read: true, create: true });
    try {
      // A crash mid-append can leave a tail without "\n". Appending straight after it would
      // glue the new record onto the fragment. Terminate the fragment and mark it, in the same
      // write as the new record, without touching any earlier byte (append-only is preserved).
      let prefix = "";
      const size = (await f.stat()).size;
      if (size > 0) {
        await f.seek(size - 1, Deno.SeekMode.Start);
        const last = new Uint8Array(1);
        await f.read(last);
        if (last[0] !== 0x0a) {
          // A complete record that only lacks its newline needs just the newline; an
          // incomplete fragment also gets the marker.
          const text = await Deno.readTextFile(this.#path);
          const tail = text.slice(text.lastIndexOf("\n") + 1);
          let complete = false;
          try {
            JSON.parse(tail);
            complete = true;
          } catch { /* a fragment */ }
          prefix = complete ? "\n" : "\n" + JSON.stringify({ type: TORN_MARKER }) + "\n";
        }
      }
      await writeAll(f, new TextEncoder().encode(prefix + JSON.stringify(ev) + "\n"));
    } finally {
      f.close();
    }
  }

  async issue(a: Omit<IssuedEvent, "type" | "issued_at">): Promise<IssuedEvent> {
    const ev: IssuedEvent = { type: "issued", ...a, issued_at: this.now() };
    await this.#append(ev);
    return ev;
  }

  /** `at` is the evidenced start (the first L2 event after the issue, spec §3.1); default: now. */
  async started(id: string, at?: string): Promise<void> {
    await this.#append({ type: "started", id, started_at: at ?? this.now() });
  }

  /** `by` defaults to `baton`: only the `done` command and the judgment it carries are `agent`. */
  async done(id: string, result: string, by: DoneBy = "baton"): Promise<void> {
    await this.#append({ type: "done", id, done_at: this.now(), result, by });
  }

  async exec(e: Omit<ExecEvent, "type" | "at">): Promise<void> {
    await this.#append({ type: "exec", ...e, at: this.now() });
  }

  async delivery(d: Omit<DeliveryEvent, "type">): Promise<void> {
    await this.#append({ type: "delivery", ...d });
  }

  /**
   * `tick` and `next` can run at once, each deciding from events it read earlier, so the log is
   * read again under a lock of its own (nothing else is taken while it is held). Returns false,
   * writing nothing, when the decision no longer holds: a close whose stall is not the open one,
   * or an open while one is open or that reaches back over a start recorded meanwhile.
   */
  async stall(s: Omit<StallEvent, "type" | "at">): Promise<boolean> {
    const release = await acquireDirLock({ dir: `${this.#path}.stall.lock`, what: "stall log" });
    try {
      const mine = (await this.events()).filter((e): e is StallEvent =>
        e.type === "stall" && e.session === s.session
      );
      const last = mine.at(-1);
      const open = last?.phase === "open" ? last : undefined;
      const stale = s.phase === "close"
        ? open?.since !== s.since
        : !!open || mine.some((e) =>
          e.resolved === "started" && !!e.started_at &&
          Date.parse(e.started_at) > Date.parse(s.since)
        );
      if (stale) return false;
      await this.#append({ type: "stall", ...s, at: this.now() });
      return true;
    } finally {
      await release();
    }
  }

  /** `at` is the instant of the reading; default: now. */
  async runtime(e: Omit<RuntimeStateEvent, "type" | "at"> & { at?: string }): Promise<void> {
    await this.#append({ type: "runtime", ...e, at: e.at ?? this.now() });
  }

  /** One L5 record: the figures, or `unknown` with the reason. */
  async usage(source: "next" | "tick", u: UsageReading): Promise<void> {
    await this.#append(
      u.known
        ? {
          type: "usage",
          source,
          known: true,
          week_share: u.weekShare,
          five_hour_share: u.fiveHourShare,
          observed_at: u.observedAt,
          at: this.now(),
        }
        : { type: "usage", source, known: false, reason: u.reason, at: this.now() },
    );
  }

  async receiveClass(e: Omit<ReceiveClassEvent, "type" | "at">): Promise<void> {
    await this.#append({ type: "receive_class", ...e, at: this.now() });
  }

  async receiveRef(e: Omit<ReceiveRefEvent, "type" | "at">): Promise<void> {
    await this.#append({ type: "receive_ref", ...e, at: this.now() });
  }

  async receiveOther(e: Omit<ReceiveOtherEvent, "type" | "at">): Promise<void> {
    await this.#append({ type: "receive_other", ...e, at: this.now() });
  }

  async precedent(e: Omit<PrecedentEvent, "type" | "at">): Promise<void> {
    await this.#append({ type: "precedent", ...e, at: this.now() });
  }

  async jev(e: Omit<JevEvent, "type" | "at">): Promise<void> {
    await this.#append({ type: "jev", ...e, at: this.now() });
  }

  /**
   * Record a scene for the ladder. Idempotent per scene id: a second call with an id already
   * recorded writes nothing and returns false. A body that fails `sceneProblems` throws.
   */
  async scene(e: Omit<SceneEvent, "type" | "at">): Promise<boolean> {
    const problems = sceneProblems(e);
    if (problems.length) throw new Error(`bad scene: ${problems.join("; ")}`);
    if ((await this.events()).some((x) => x.type === "scene" && x.id === e.id)) return false;
    await this.#append({ type: "scene", ...e, at: this.now() });
    return true;
  }

  /** A scene was routed (rule, Jev, LLM judgment or gate). Idempotent per scene: the first one stands. */
  async sceneRouted(e: Omit<SceneRoutedEvent, "type" | "at">): Promise<boolean> {
    if ((await this.events()).some((x) => x.type === "scene_routed" && x.scene === e.scene)) {
      return false;
    }
    await this.#append({ type: "scene_routed", ...e, at: this.now() });
    return true;
  }

  /**
   * `to` adopts the work of `from` (S8). Idempotent per (from, to, record): a second call writes
   * nothing and returns false. A self-adoption or a malformed name throws.
   */
  async adopt(e: Omit<SessionAdoptEvent, "type" | "at">): Promise<boolean> {
    if (e.from === e.to) throw new Error("a session cannot adopt its own work");
    for (const s of [e.from, e.to]) {
      if (typeof s !== "string" || !SESSION.test(s)) throw new Error(`bad session name ${s}`);
    }
    if (
      (await this.events()).some((x) =>
        x.type === "session_adopt" && x.from === e.from && x.to === e.to && x.record === e.record
      )
    ) return false;
    await this.#append({ type: "session_adopt", ...e, at: this.now() });
    return true;
  }

  /** A gate closed (by baton's answer or outside baton); R5 reads these. */
  async gateClosed(e: Omit<GateClosedEvent, "type" | "at">): Promise<void> {
    await this.#append({ type: "gate_closed", ...e, at: this.now() });
  }

  async events(): Promise<LogEvent[]> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.#path);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return [];
      throw e;
    }
    const out: LogEvent[] = [];
    const lines = text.split("\n");
    let bad = 0; // 1-based number of a pending unparsable line, or 0
    const corrupt = (n: number) => new Error(`corrupt action log line ${n} in ${this.#path}`);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] === "") continue;
      let ev: { type?: string };
      try {
        ev = JSON.parse(lines[i]);
      } catch {
        // A torn last line (crash mid-append) is ignored; one anywhere else is corruption
        // unless the next append terminated it with a torn-tail marker.
        if (i === lines.length - 1) continue;
        if (bad) throw corrupt(bad);
        bad = i + 1;
        continue;
      }
      if (ev.type === TORN_MARKER) {
        // Two appenders can both repair the same fragment, leaving a second marker after a
        // valid record. A marker carries no data, so an extra one is harmless.
        bad = 0;
        continue;
      }
      if (bad) throw corrupt(bad);
      out.push(ev as LogEvent);
    }
    if (bad) throw corrupt(bad);
    return out;
  }

  async actions(): Promise<Map<string, ActionRecord>> {
    const m = new Map<string, ActionRecord>();
    for (const ev of await this.events()) {
      if (ev.type === "issued") {
        const { type: _t, ...rest } = ev;
        m.set(ev.id, rest);
      } else if (ev.type === "started") {
        const a = m.get(ev.id);
        if (a && !a.started_at) a.started_at = ev.started_at;
      } else if (ev.type === "done") {
        const a = m.get(ev.id);
        if (a && !a.done_at) {
          a.done_at = ev.done_at;
          a.result = ev.result;
          if (ev.by !== undefined) a.done_by = ev.by;
        }
      }
    }
    return m;
  }

  /** The session's latest issued action that has not been reported done. */
  async openAction(session: string): Promise<ActionRecord | null> {
    let open: ActionRecord | null = null;
    for (const a of (await this.actions()).values()) {
      if (a.session === session && !a.done_at) open = a;
    }
    return open;
  }
}
