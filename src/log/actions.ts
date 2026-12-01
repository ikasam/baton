// L1 action log (spec §1): `actions.jsonl`, append-only, written only by the
// baton CLI. One JSON object per line. A record is never rewritten: an action
// is an `issued` event, later followed by `started`, `done` and `exec` events
// that reference its id. The clock and the id source are injected, so tests
// need no wall-clock timing.

import type { ActionKind } from "../core/actions.ts";
import type { GateClosedEvent } from "../core/review.ts";
import { writeAll } from "./write_all.ts";
import { ruleKey, type Scene } from "../rules/key.ts";
import type { Rule, RuleStore } from "../rules/store.ts";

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

export interface DoneEvent {
  type: "done";
  id: string;
  done_at: string;
  /** Agent-supplied value. */
  result: string;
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

export type LogEvent =
  | GateClosedEvent
  | IssuedEvent
  | StartedEvent
  | DoneEvent
  | ExecEvent
  | DeliveryEvent
  | StallEvent
  | ReceiveClassEvent
  | ReceiveRefEvent
  | ReceiveOtherEvent
  | PrecedentEvent;

/** An action as folded from its events. */
export interface ActionRecord extends Omit<IssuedEvent, "type"> {
  started_at?: string;
  done_at?: string;
  result?: string;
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

  async started(id: string): Promise<void> {
    await this.#append({ type: "started", id, started_at: this.now() });
  }

  async done(id: string, result: string): Promise<void> {
    await this.#append({ type: "done", id, done_at: this.now(), result });
  }

  async exec(e: Omit<ExecEvent, "type" | "at">): Promise<void> {
    await this.#append({ type: "exec", ...e, at: this.now() });
  }

  async delivery(d: Omit<DeliveryEvent, "type">): Promise<void> {
    await this.#append({ type: "delivery", ...d });
  }

  async stall(s: Omit<StallEvent, "type" | "at">): Promise<void> {
    await this.#append({ type: "stall", ...s, at: this.now() });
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

/**
 * Look a scene up in the rule store and ALWAYS append the `precedent` event, hit or miss. A
 * malformed store throws before anything is logged (fail closed); a failed append throws and the
 * caller retries (the lookup is a pure read, so a retry is safe).
 */
export async function lookupLogged(
  store: Pick<RuleStore, "lookup">,
  log: Pick<ActionLog, "precedent">,
  q: { session: string; action: string | null; kindName: string; scene: Scene },
): Promise<{ key: string; key_text: string; hit: boolean; rule?: Rule }> {
  const { key, key_text } = await ruleKey(q.kindName, q.scene);
  const rule = await store.lookup(key);
  await log.precedent({
    session: q.session,
    action: q.action,
    key,
    kind: q.kindName,
    hit: rule !== undefined,
    ...(rule ? { rule: rule.id } : {}),
  });
  return { key, key_text, hit: rule !== undefined, rule };
}
