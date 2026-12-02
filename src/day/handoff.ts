// The structured handoff (spec Appendix A E6; sk-ief1: an open item must never be dropped).
//
//   <state dir>/handoff.json
//   { version: 1, record, written_at, items: [ { id, kind, ref, next_action, consumed: false } ] }
//
// E6 writes it for ALL open items. The item kinds are a CLOSED list: each kind has exactly ONE fixed
// consuming action text (`CONSUMERS`), and `next_action` of an item is that text. E6 FAILS CLOSED
// when the scan finds an open thing whose kind has no consumer: it writes nothing and names the
// thing, it never drops it. Consuming the items is the day start's S8 (src/day/consume.ts): ONE
// action per item, `baton day s8 --item <id>`. Its effect is the same for every kind: the subject is
// RE-VERIFIED against the live system; still open -> TAKEN OVER by the day-start orchestrator for
// real (work owned by a predecessor session is adopted by an L1 `session_adopt` event and its open
// actions are closed `superseded`; a task of a gone holder is released to the queue) and then left to
// the ordinary flow (the order RECEIVE > ... > DISPATCH > WAIT picks it up, as the NEW session's);
// no longer open -> recorded as resolved. Either way the item is marked consumed once. The texts below
// are the per-kind wording of that effect (what "open" means and who picks it up).

import type { ActionRecord, LogEvent } from "../log/actions.ts";
import { pendingReview } from "../core/review.ts";
import { pendingOther } from "../request/other.ts";
import { foldScenes } from "../request/scene.ts";

export const HANDOFF_FILE = "handoff.json";

/** kind -> its one fixed consuming action. A kind that is not a key here cannot be handed off. */
export const CONSUMERS = {
  unconfirmed_worker:
    "Read the worker (ref) in L6 and the adapter: still stopped, or running in L6 but absent in the " +
    "adapter: open, taken over (day start S6 resumed or reported it; the ordinary rules apply); " +
    "running or gone: resolved.",
  held_task:
    "Read the task (ref) in the task store: not closed: open, taken over (a live or resumed holder " +
    "keeps it; a holder that is gone - retired, not in L6, or stopped and absent after S6 gave up - " +
    "loses it: the task is released to the unassigned open queue and the ordinary dispatch takes " +
    "it); closed: resolved.",
  open_gate:
    "Read the gate (ref): still waiting for the user: open, taken over (the orchestrator WAITs on " +
    "it); answered or closed: resolved (its RULE_REVIEW is issued by the ordinary order).",
  pending_review:
    "Read L1: the review of the decision (ref) is still pending: open, taken over (its session's " +
    "work is adopted by the day-start session, which issues the RULE_REVIEW in the ordinary " +
    "order); done: resolved.",
  unrouted_scene:
    "Read L1: the scene (ref) is still unrouted: open, taken over (its session's work is adopted; " +
    "the new session's ladder routes it in the ordinary order: rule, Jev, judge, gate); routed: " +
    "resolved.",
  pending_other:
    "Read L1: the human turn (ref) classified `other` is still pending: open, taken over (its " +
    "session's work is adopted; the new session looks up a rule or issues the ASK); settled: " +
    "resolved.",
  open_ask:
    "Read L1: the ASK action (ref) is still open: open, taken over (the work is adopted and the " +
    "ASK is closed `superseded`; the new session's `baton next` issues it again; an ASK whose gate " +
    "is already opened fails S8 closed); closed: resolved.",
  open_judge:
    "Read L1: the `WORK judge` action (ref) is still open: open, taken over (the work is adopted " +
    "and the judge is closed `superseded`, issued again to the new session; a committed judgment " +
    "is finished by the new session); closed: resolved.",
  open_receive:
    "Read L1: the RECEIVE action (ref) is still open: open, taken over (the work is adopted and " +
    "the RECEIVE is closed `superseded`, which frees its turn: the new session receives it); " +
    "closed: resolved.",
  open_dispatch:
    "Read L1: the DISPATCH action (ref) is still open: open, taken over (the work is adopted and " +
    "the DISPATCH is closed `superseded`; the new session's `baton next` decides it again from " +
    "the queue); closed: resolved.",
  pending_rollover:
    "Read day.json: the orchestrator rollover is still pending: open, taken over; cleared (day " +
    "start S7 starts the successor = this session and retires the old record): resolved.",
} as const;

export type HandoffKind = keyof typeof CONSUMERS;

export const isHandoffKind = (k: string): k is HandoffKind =>
  Object.prototype.hasOwnProperty.call(CONSUMERS, k);

/** Something the scan found open; `kind` may be one no consumer exists for. */
export interface OpenThing {
  kind: string;
  ref: string;
}

export interface HandoffItem {
  id: string;
  kind: HandoffKind;
  ref: string;
  next_action: string;
  consumed: boolean;
  /** Set by S8 with `consumed`: the verdict (`open` = taken over, `resolved`). */
  outcome?: "open" | "resolved";
  consumed_at?: string;
}

export interface HandoffFile {
  version: 1;
  record: string;
  written_at: string;
  items: HandoffItem[];
}

/** Everything the scan needs, as plain data (the caller does the I/O). */
export interface ScanInput {
  events: LogEvent[];
  actions: Map<string, ActionRecord>;
  /** Workers E4 reported as not confirmed absent. */
  unconfirmed: string[];
  /** Open tasks held by workers that are not stopped: the caller read them from the task store. */
  heldTasks: { worker: string; task: string }[];
  /** Gates that wait for the user's answer. */
  openGates: string[];
  rpend: boolean;
}

/** A day-step RUN (the E6 action itself, among others) is not an open item. */
export const isDayStepAction = (a: Pick<ActionRecord, "kind" | "commands">): boolean =>
  (a.kind === "RUN" || a.kind === "ROLLOVER") && a.commands.length > 0 &&
  a.commands.every((c) => c.startsWith("baton day "));

/** Every open thing, sorted and deduplicated. Pure. */
export function scanOpenThings(i: ScanInput): OpenThing[] {
  const out: OpenThing[] = [];
  for (const w of i.unconfirmed) out.push({ kind: "unconfirmed_worker", ref: w });
  for (const t of i.heldTasks) out.push({ kind: "held_task", ref: t.task });
  for (const g of i.openGates) out.push({ kind: "open_gate", ref: g });
  for (const p of pendingReview(i.events)) out.push({ kind: "pending_review", ref: p.ref });
  for (const s of foldScenes(i.events).states) {
    if (s.routed === undefined) out.push({ kind: "unrouted_scene", ref: s.scene.id });
  }
  for (const p of pendingOther(i.events)) out.push({ kind: "pending_other", ref: p.turn });
  for (const a of i.actions.values()) {
    if (a.role !== "orchestrator" || a.done_at) continue;
    if (a.kind === "WAIT" || a.kind === "STOP" || isDayStepAction(a)) continue;
    if (a.kind === "RULE_REVIEW") continue; // the same decision as its `pending_review`
    if (a.kind === "ASK") out.push({ kind: "open_ask", ref: a.id });
    else if (a.kind === "WORK" && a.detail === "judge") out.push({ kind: "open_judge", ref: a.id });
    else if (a.kind === "RECEIVE") out.push({ kind: "open_receive", ref: a.id });
    else if (a.kind === "DISPATCH") out.push({ kind: "open_dispatch", ref: a.id });
    else out.push({ kind: `open_action:${a.kind}`, ref: a.id });
  }
  if (i.rpend) out.push({ kind: "pending_rollover", ref: "orchestrator" });
  const seen = new Set<string>();
  return out.filter((t) => {
    const k = `${t.kind}\u0000${t.ref}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((
    a,
    b,
  ) => (a.kind + a.ref < b.kind + b.ref ? -1 : a.kind + a.ref > b.kind + b.ref ? 1 : 0));
}

export type BuildResult =
  | { ok: true; items: HandoffItem[] }
  | { ok: false; unhandled: OpenThing[] };

/** The items of the open things; any thing of a kind with no consumer fails the build. */
export function buildItems(things: OpenThing[]): BuildResult {
  const unhandled = things.filter((t) => !isHandoffKind(t.kind));
  if (unhandled.length > 0) return { ok: false, unhandled };
  return {
    ok: true,
    items: things.map((t) => ({
      id: `${t.kind}:${t.ref}`,
      kind: t.kind as HandoffKind,
      ref: t.ref,
      next_action: CONSUMERS[t.kind as HandoffKind],
      consumed: false,
    })),
  };
}

/** Read handoff.json: null when missing; a file that does not parse is an error (never dropped). */
export async function readHandoff(stateDir: string): Promise<HandoffFile | null> {
  let text: string;
  try {
    text = await Deno.readTextFile(`${stateDir}/${HANDOFF_FILE}`);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    throw new Error("handoff.json is not valid JSON");
  }
  return checkHandoff(o);
}

/**
 * Validate the shape of a handoff (fail closed: a handoff that is not exactly this is corrupt and
 * is never read as `missing` or `empty`). A kind this build has no consumer for is NOT a shape
 * error here: it is found at S8, which refuses it by name.
 */
export function checkHandoff(o: unknown): HandoffFile {
  const h = o as Record<string, unknown> | null;
  if (typeof h !== "object" || h === null || h.version !== 1 || !Array.isArray(h.items)) {
    throw new Error("handoff.json is not a handoff");
  }
  const seen = new Set<string>();
  for (const i of h.items as unknown[]) {
    const x = i as Record<string, unknown> | null;
    if (
      typeof x !== "object" || x === null || typeof x.id !== "string" || x.id === "" ||
      typeof x.kind !== "string" || typeof x.ref !== "string" ||
      typeof x.next_action !== "string" || typeof x.consumed !== "boolean"
    ) throw new Error("handoff.json: an item is malformed");
    if (seen.has(x.id)) throw new Error(`handoff.json: duplicate item id ${x.id}`);
    seen.add(x.id);
  }
  if (typeof h.record !== "string" || typeof h.written_at !== "string") {
    throw new Error("handoff.json: record / written_at are missing");
  }
  return h as unknown as HandoffFile;
}

export const hasUnconsumed = (h: HandoffFile | null): boolean =>
  !!h && h.items.some((i) => !i.consumed);

/**
 * The handoff to write: the previous file's items are all kept (an unconsumed item of an earlier
 * day end is never dropped), the new ones are added by id.
 */
export function mergeHandoff(
  prev: HandoffFile | null,
  record: string,
  at: string,
  fresh: HandoffItem[],
): HandoffFile {
  const items = [...(prev?.items ?? [])];
  for (const i of fresh) {
    const idx = items.findIndex((x) => x.id === i.id);
    if (idx < 0) items.push(i);
    else if (items[idx].consumed) items[idx] = i; // the old one was consumed: it is open again
  }
  return { version: 1, record, written_at: at, items };
}

/** Replace handoff.json atomically. */
export async function writeHandoff(stateDir: string, h: HandoffFile): Promise<void> {
  const path = `${stateDir}/${HANDOFF_FILE}`;
  await Deno.mkdir(stateDir, { recursive: true });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(tmp, JSON.stringify(h, null, 2) + "\n", { createNew: true });
    await Deno.rename(tmp, path);
  } catch (e) {
    try {
      await Deno.remove(tmp);
    } catch { /* nothing to clean */ }
    throw e;
  }
}
