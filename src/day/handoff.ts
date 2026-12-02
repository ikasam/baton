// The structured handoff (spec Appendix A E6; sk-ief1: an open item must never be dropped).
//
//   <state dir>/handoff.json
//   { version: 1, record, written_at, items: [ { id, kind, ref, next_action, consumed: false } ] }
//
// E6 writes it for ALL open items. The item kinds are a CLOSED list: each kind has exactly ONE fixed
// consuming action text (`CONSUMERS`), and `next_action` of an item is that text. E6 FAILS CLOSED
// when the scan finds an open thing whose kind has no consumer: it writes nothing and names the
// thing, it never drops it. Consuming the items is the day start's S8 (PR B of child 7): the
// consuming runtime is not part of this build, only the closed table it will read.

import type { ActionRecord, LogEvent } from "../log/actions.ts";
import { pendingReview } from "../core/review.ts";
import { pendingOther } from "../request/other.ts";
import { foldScenes } from "../request/scene.ts";

export const HANDOFF_FILE = "handoff.json";

/** kind -> its one fixed consuming action. A kind that is not a key here cannot be handed off. */
export const CONSUMERS = {
  unconfirmed_worker:
    "Read the adapter state of the worker (ref): absent: mark it stopped in L6 and resume it; " +
    "still running: treat it as working.",
  held_task:
    "Read the task (ref) and its holder: a holder that is gone hands it back to the dispatch " +
    "queue; a holder that runs keeps it.",
  open_gate:
    "Read the gate (ref): answered: issue its RULE_REVIEW; still open: wait for the user's answer.",
  pending_review: "Issue the RULE_REVIEW of the decision (ref) with `baton next` and finish it.",
  unrouted_scene:
    "Route the scene (ref) through the ladder: `baton next` does it (rule, Jev, judge, gate).",
  pending_other:
    "Settle the human turn (ref) that was classified `other`: `baton next` looks up a rule or " +
    "issues the ASK.",
  open_ask:
    "Print the open ASK action (ref) again with `baton next` and finish it, or let `next` " +
    "supersede it.",
  open_judge:
    "Print the open `WORK judge` action (ref) again with `baton next` and finish it, or let " +
    "`next` supersede it.",
  open_receive:
    "Print the open RECEIVE action (ref) again with `baton next` and classify the human turn.",
  open_dispatch:
    "Print the open DISPATCH action (ref) again with `baton next`, or let `next` supersede it.",
  pending_rollover:
    "Start the orchestrator's successor now (day start S7) and retire the old session.",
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
  a.kind === "RUN" && a.commands.length > 0 && a.commands.every((c) => c.startsWith("baton day "));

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
  const o = JSON.parse(text);
  if (o?.version !== 1 || !Array.isArray(o.items)) throw new Error("handoff.json is not a handoff");
  return o as HandoffFile;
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
