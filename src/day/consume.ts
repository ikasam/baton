// S8: the consuming effect of one handoff item (spec Appendix A S8; sk-ief1: nothing is dropped).
//
// Every kind of the closed table (src/day/handoff.ts `CONSUMERS`) has the SAME fixed effect, applied
// to the item's own subject:
//   1. RE-VERIFY the subject against the live system (`verifyItem`: which source decides is per kind);
//   2. still open  -> the verdict is `open`: the day-start orchestrator takes it over and the
//                     subject stays with the ordinary flow (an open gate stays `WAIT gate:<id>`, a
//                     pending review is issued by the ordinary order RULE_REVIEW > JUDGE > ASK, an
//                     open DISPATCH is printed again by `next`, ...); S8 changes NOTHING of it;
//      no longer open -> the verdict is `resolved`.
//   3. the verdict is recorded once (L1 `day s8 <record> <item> verdict`), then the item is marked
//      consumed in handoff.json (`consumed`, `outcome`, `consumed_at`).
// A kind that is not in the table has no consumer: `verifyItem` throws and S8 fails closed.

import { pendingReview } from "../core/review.ts";
import type { ActionRecord, LogEvent } from "../log/actions.ts";
import type { SessionRegistry } from "../log/sessions.ts";
import type { RuntimeAdapter } from "../runtime/port.ts";
import { pendingOther } from "../request/other.ts";
import { foldScenes } from "../request/scene.ts";
import { type HandoffKind, isHandoffKind } from "./handoff.ts";
import type { DayState } from "./state.ts";

export type Verdict = "open" | "resolved";

export interface ConsumeDeps {
  registry: Pick<SessionRegistry, "get">;
  runtime: Pick<RuntimeAdapter, "state"> | undefined;
  taskStatus?(id: string): Promise<"open" | "closed" | "missing">;
  /** Gates that wait for the user, read from the gate store ALWAYS (never a shortcut to `none`). */
  verifyGates?(): Promise<string[]>;
}

const live = (a: ActionRecord | undefined) => !!a && !a.done_at;

/** The verdict for one item; throws when the subject cannot be read (S8 stays) or has no consumer. */
export async function verifyItem(
  deps: ConsumeDeps,
  day: Pick<DayState, "rpend">,
  item: { kind: string; ref: string },
  events: LogEvent[],
  actions: Map<string, ActionRecord>,
): Promise<Verdict> {
  if (!isHandoffKind(item.kind)) {
    throw new Error(`no consuming action exists for the item kind ${item.kind}`);
  }
  const kind: HandoffKind = item.kind;
  switch (kind) {
    case "unconfirmed_worker": {
      const rec = await deps.registry.get(item.ref);
      if (!rec || rec.state === "retired" || rec.state === "retiring") return "resolved";
      if (rec.state === "stopped") return "open"; // S6 reported it after three failed resumes
      if (!deps.runtime) throw new Error("no runtime adapter to read the state of " + item.ref);
      const s = await deps.runtime.state(rec.handle);
      if (s === "absent" || s === "exited") return "open"; // absent but not stopped in L6
      if (s === "unknown") throw new Error(`the adapter state of ${item.ref} could not be read`);
      return "resolved"; // running: treated as working
    }
    case "held_task": {
      if (!deps.taskStatus) {
        throw new Error("the task store cannot be read (no beads dir): " + item.ref);
      }
      return (await deps.taskStatus(item.ref)) === "open" ? "open" : "resolved";
    }
    case "open_gate": {
      if (!deps.verifyGates) throw new Error("the gate store cannot be read (no beads dir)");
      return (await deps.verifyGates()).includes(item.ref) ? "open" : "resolved";
    }
    case "pending_review":
      return pendingReview(events).some((p) => p.ref === item.ref) ? "open" : "resolved";
    case "unrouted_scene":
      return foldScenes(events).states.some((s) =>
          s.scene.id === item.ref && s.routed === undefined
        )
        ? "open"
        : "resolved";
    case "pending_other":
      return pendingOther(events).some((p) => p.turn === item.ref) ? "open" : "resolved";
    case "open_ask":
    case "open_judge":
    case "open_receive":
    case "open_dispatch":
      return live(actions.get(item.ref)) ? "open" : "resolved";
    case "pending_rollover":
      return day.rpend ? "open" : "resolved";
  }
}
