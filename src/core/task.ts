// Task transition function: a 1:1 port of spec/task.fsl (design spec §3.2 Task,
// §4). Names of enum values and state fields are those of the model, so the
// replay conformance test can compare states field by field. Pure: no I/O and
// no clock. In the model every right-hand side reads the OLD state; the code
// below keeps that by reading `s` (old) and building a new object.

export type Status =
  | "Open"
  | "Hooked"
  | "InProgress"
  | "Blocked"
  | "Deferred"
  | "Closed";

// NoOne = unassigned; User = the human; Orch = an orchestrator; AgentA/AgentB
// stand for any two worker sessions.
export type Who = "NoOne" | "User" | "AgentA" | "AgentB" | "Orch";

export type Op =
  | "ONone"
  | "OHandoff"
  | "OGiveUser"
  | "OStart"
  | "OAskUser"
  | "OBlock"
  | "OBlockersClose"
  | "OUnblock"
  | "ORelease"
  | "OTakeback"
  | "ODefer"
  | "OWake"
  | "OUndefer"
  | "OClose"
  | "ODrop"
  | "OReopen"
  | "OMarkUserFeedback";

export interface TaskState {
  status: Status;
  assignee: Who;
  needs_reply: boolean;
  open_blocker: boolean;
  started: boolean;
  user_feedback: boolean;
  confirm_asked: boolean;
  snoozed: boolean;
  wake_to: Who;
  // ghosts: the arguments of the step that produced this state
  act: Who;
  gone: boolean;
  rc: boolean;
  op: Op;
}

export type TaskAction =
  | { name: "handoff"; params: { actor: Who; to: Who } }
  | { name: "give_user"; params: { reply: boolean } }
  | { name: "start"; params: { actor: Who } }
  | { name: "ask_user"; params: { actor: Who; recheck: boolean } }
  | { name: "block"; params: { actor: Who } }
  | { name: "blockers_close"; params: Record<string, never> }
  | { name: "unblock"; params: { actor: Who } }
  | { name: "release"; params: { actor: Who; holder_gone: boolean } }
  | {
    name: "takeback";
    params: { actor: Who; to: Who; holder_gone: boolean };
  }
  | { name: "defer"; params: { actor: Who } }
  | { name: "wake"; params: Record<string, never> }
  | { name: "undefer"; params: { actor: Who } }
  | {
    name: "close";
    params: { actor: Who; holder_gone: boolean; recheck: boolean };
  }
  | { name: "drop"; params: { actor: Who; recheck: boolean } }
  | { name: "reopen"; params: { actor: Who } }
  | { name: "mark_user_feedback"; params: Record<string, never> };

export type TaskResult =
  | { ok: true; state: TaskState }
  | { ok: false; reason: string };

export const INIT: TaskState = {
  status: "Open",
  assignee: "NoOne",
  needs_reply: false,
  open_blocker: false,
  started: false,
  user_feedback: false,
  confirm_asked: false,
  snoozed: false,
  wake_to: "NoOne",
  act: "NoOne",
  gone: false,
  rc: false,
  op: "ONone",
};

const isAgent = (w: Who) => w === "AgentA" || w === "AgentB" || w === "Orch";
const isWorker = (w: Who) => w === "AgentA" || w === "AgentB";
const active = (s: Status) => s === "Open" || s === "Hooked" || s === "InProgress";

const fail = (reason: string): TaskResult => ({ ok: false, reason });
const next = (s: TaskState, change: Partial<TaskState>): TaskResult => ({
  ok: true,
  state: { ...s, ...change },
});

/** The status a started/unstarted holder gets back (unblock, wake, undefer). */
function restored(s: TaskState): Status {
  if (s.assignee === "NoOne" || s.assignee === "User") return "Open";
  return s.started ? "InProgress" : "Hooked";
}

/**
 * Apply one action of spec/task.fsl. `ok: false` is the model's `requires`
 * failing (the state does not change).
 */
export function applyTask(s: TaskState, a: TaskAction): TaskResult {
  switch (a.name) {
    case "handoff": {
      const { actor, to } = a.params;
      if (actor !== "Orch") return fail("handoff: actor must be Orch");
      if (!isWorker(to)) return fail("handoff: target must be a worker");
      if (s.status !== "Open") return fail("handoff: status must be Open");
      if (!(s.assignee === "NoOne" || s.assignee === "User")) {
        return fail("handoff: assignee must be NoOne or User");
      }
      if (s.open_blocker) return fail("handoff: open blocker");
      return next(s, {
        status: "Hooked",
        assignee: to,
        started: false,
        needs_reply: false,
        wake_to: "NoOne",
        act: actor,
        op: "OHandoff",
        gone: false,
        rc: false,
      });
    }
    case "give_user": {
      if (s.status !== "Open") return fail("give_user: status must be Open");
      if (s.assignee !== "NoOne") return fail("give_user: must be unassigned");
      if (s.open_blocker) return fail("give_user: open blocker");
      return next(s, {
        assignee: "User",
        needs_reply: a.params.reply,
        wake_to: "NoOne",
        act: "NoOne",
        op: "OGiveUser",
        gone: false,
        rc: false,
      });
    }
    case "start": {
      const { actor } = a.params;
      if (!isAgent(actor)) return fail("start: actor must be an agent");
      if (!(s.status === "Hooked" || s.status === "Open")) {
        return fail("start: status must be Hooked or Open");
      }
      if (s.open_blocker) return fail("start: open blocker");
      const ok = (s.status === "Hooked" && s.assignee === actor) ||
        (s.status === "Open" &&
          (s.assignee === "NoOne" || s.assignee === actor));
      if (!ok) return fail("start: not the holder");
      return next(s, {
        status: "InProgress",
        assignee: actor,
        started: true,
        needs_reply: false,
        confirm_asked: false,
        wake_to: "NoOne",
        act: actor,
        op: "OStart",
        gone: false,
        rc: false,
      });
    }
    case "ask_user": {
      const { actor, recheck } = a.params;
      if (!isAgent(actor)) return fail("ask_user: actor must be an agent");
      if (!(s.status === "InProgress" || s.status === "Hooked")) {
        return fail("ask_user: status must be InProgress or Hooked");
      }
      if (s.assignee !== actor) return fail("ask_user: not the holder");
      if (s.open_blocker) return fail("ask_user: open blocker");
      if (s.user_feedback && !recheck) {
        return fail("ask_user: user-feedback needs a recheck");
      }
      return next(s, {
        status: "Closed",
        confirm_asked: true,
        act: actor,
        op: "OAskUser",
        gone: false,
        rc: recheck,
      });
    }
    case "block": {
      const { actor } = a.params;
      if (!isAgent(actor)) return fail("block: actor must be an agent");
      if (!(active(s.status) || s.status === "Blocked")) {
        return fail("block: status must be active or Blocked");
      }
      if (!(actor === s.assignee || actor === "Orch")) {
        return fail("block: only the holder or an orchestrator");
      }
      return next(s, {
        status: "Blocked",
        open_blocker: true,
        act: actor,
        op: "OBlock",
        gone: false,
        rc: false,
      });
    }
    case "blockers_close": {
      if (!s.open_blocker) return fail("blockers_close: no open blocker");
      return next(s, {
        open_blocker: false,
        act: "NoOne",
        op: "OBlockersClose",
        gone: false,
        rc: false,
      });
    }
    case "unblock": {
      const { actor } = a.params;
      if (!isAgent(actor)) return fail("unblock: actor must be an agent");
      if (s.status !== "Blocked") return fail("unblock: status must be Blocked");
      if (s.open_blocker) return fail("unblock: a blocker is still open");
      return next(s, {
        status: restored(s),
        act: actor,
        op: "OUnblock",
        gone: false,
        rc: false,
      });
    }
    case "release": {
      const { actor, holder_gone } = a.params;
      if (!isAgent(actor)) return fail("release: actor must be an agent");
      const stateOk = s.status === "Hooked" || s.status === "InProgress" ||
        ((s.status === "Open" || s.status === "Deferred") &&
          isAgent(s.assignee)) ||
        (s.status === "Blocked" && isAgent(s.assignee) && actor === "Orch" &&
          holder_gone);
      if (!stateOk) return fail("release: wrong status");
      if (!(actor === s.assignee || holder_gone)) {
        return fail("release: not the holder");
      }
      const keep = s.status === "Blocked" || s.status === "Deferred";
      return next(s, {
        status: keep ? s.status : "Open",
        assignee: "NoOne",
        started: s.status === "Blocked" ? s.started : false,
        act: actor,
        op: "ORelease",
        gone: holder_gone,
        rc: false,
      });
    }
    case "takeback": {
      const { actor, to, holder_gone } = a.params;
      if (actor !== "Orch") return fail("takeback: actor must be Orch");
      if (!isWorker(to)) return fail("takeback: target must be a worker");
      if (!(s.status === "Hooked" || s.status === "InProgress")) {
        return fail("takeback: status must be Hooked or InProgress");
      }
      if (to === s.assignee) return fail("takeback: same holder");
      if (!(s.status === "Hooked" || holder_gone)) {
        return fail("takeback: in-progress needs a gone holder");
      }
      return next(s, {
        status: "Hooked",
        assignee: to,
        started: false,
        act: actor,
        op: "OTakeback",
        gone: holder_gone,
        rc: false,
      });
    }
    case "defer": {
      const { actor } = a.params;
      if (!isAgent(actor)) return fail("defer: actor must be an agent");
      if (!active(s.status)) return fail("defer: status must be active");
      if (!(!isWorker(actor) || actor === s.assignee)) {
        return fail("defer: a worker defers only its own task");
      }
      return next(s, {
        status: "Deferred",
        snoozed: true,
        wake_to: isAgent(s.assignee) ? s.assignee : "NoOne",
        assignee: isAgent(s.assignee) ? "NoOne" : s.assignee,
        act: actor,
        op: "ODefer",
        gone: false,
        rc: false,
      });
    }
    case "wake": {
      if (s.status !== "Deferred") return fail("wake: status must be Deferred");
      if (!s.snoozed) return fail("wake: not snoozed");
      let status: Status;
      if (s.open_blocker) status = "Blocked";
      else if (s.wake_to !== "NoOne") status = "Open";
      else status = restored(s);
      return next(s, {
        status,
        snoozed: false,
        act: "NoOne",
        op: "OWake",
        gone: false,
        rc: false,
      });
    }
    case "undefer": {
      const { actor } = a.params;
      if (!isAgent(actor)) return fail("undefer: actor must be an agent");
      if (
        !(s.status === "Deferred" ||
          (s.status === "Open" && s.wake_to !== "NoOne"))
      ) return fail("undefer: nothing parked");
      if (
        !(!isWorker(actor) || actor === s.assignee || actor === s.wake_to)
      ) return fail("undefer: a worker undefers only its own task");
      let status: Status;
      if (s.open_blocker) status = "Blocked";
      else if (s.wake_to !== "NoOne") status = "Hooked";
      else status = restored(s);
      return next(s, {
        status,
        assignee: s.wake_to !== "NoOne" ? s.wake_to : s.assignee,
        started: s.wake_to !== "NoOne" ? false : s.started,
        wake_to: "NoOne",
        snoozed: false,
        act: actor,
        op: "OUndefer",
        gone: false,
        rc: false,
      });
    }
    case "close": {
      const { actor, holder_gone, recheck } = a.params;
      if (!(isAgent(actor) || actor === "User")) {
        return fail("close: actor must be an agent or the user");
      }
      if (s.status === "Closed") return fail("close: already closed");
      if (
        !(actor === "User" || actor === s.assignee ||
          (actor === "Orch" &&
            (s.assignee === "NoOne" || s.assignee === "User" ||
              s.assignee === "Orch" || holder_gone)))
      ) return fail("close: no authority");
      if (
        !(actor === "User" || s.started || s.assignee === "User" ||
          actor === "Orch")
      ) return fail("close: a worker closes only started work");
      if (s.user_feedback && actor !== "User" && !recheck) {
        return fail("close: user-feedback needs a recheck");
      }
      if (s.open_blocker) return fail("close: open blocker");
      return next(s, {
        status: "Closed",
        needs_reply: false,
        snoozed: false,
        wake_to: "NoOne",
        act: actor,
        op: "OClose",
        gone: holder_gone,
        rc: recheck,
      });
    }
    case "drop": {
      const { actor, recheck } = a.params;
      if (!(actor === "Orch" || actor === s.assignee)) {
        return fail("drop: no authority");
      }
      if (!isAgent(actor)) return fail("drop: actor must be an agent");
      if (
        !(s.status === "Open" || s.status === "Hooked" ||
          s.status === "Blocked" || s.status === "Deferred")
      ) return fail("drop: wrong status");
      if (s.started) return fail("drop: started work is not dropped");
      if (s.open_blocker) return fail("drop: open blocker");
      if (s.user_feedback && !recheck) {
        return fail("drop: user-feedback needs a recheck");
      }
      return next(s, {
        status: "Closed",
        needs_reply: false,
        snoozed: false,
        wake_to: "NoOne",
        act: actor,
        op: "ODrop",
        gone: false,
        rc: recheck,
      });
    }
    case "reopen": {
      const { actor } = a.params;
      if (!(isAgent(actor) || actor === "User")) {
        return fail("reopen: actor must be an agent or the user");
      }
      if (s.status !== "Closed") return fail("reopen: status must be Closed");
      return next(s, {
        status: "Open",
        assignee: "NoOne",
        started: false,
        needs_reply: false,
        confirm_asked: false,
        snoozed: false,
        wake_to: "NoOne",
        act: actor,
        op: "OReopen",
        gone: false,
        rc: false,
      });
    }
    case "mark_user_feedback": {
      if (s.status === "Closed") return fail("mark_user_feedback: closed");
      return next(s, {
        user_feedback: true,
        act: "NoOne",
        op: "OMarkUserFeedback",
        gone: false,
        rc: false,
      });
    }
  }
}

/** Names of the invariants of the model that `s` violates (empty = holds). */
export function violatedInvariants(s: TaskState): string[] {
  const v: string[] = [];
  const open_or = (x: Status) => x === "Open" || x === "Blocked" || x === "Deferred";
  if ((s.status === "Hooked" || s.status === "InProgress") && !isAgent(s.assignee)) v.push("I1");
  if (s.assignee === "User" && s.status !== "Closed" && !open_or(s.status)) v.push("I2");
  if (s.needs_reply && !(s.assignee === "User" && open_or(s.status))) v.push("I3");
  if (s.open_blocker && s.status !== "Blocked") v.push("I4");
  if (s.status === "Open" && !(s.assignee === "NoOne" || s.assignee === "User")) v.push("I6");
  if (s.status === "Closed" && s.needs_reply) v.push("I7");
  if (s.status === "Deferred" && s.assignee === "User" && !s.snoozed) v.push("I8");
  if (s.snoozed && s.status !== "Deferred") v.push("I9");
  if (
    s.wake_to !== "NoOne" &&
    !(s.assignee === "NoOne" &&
      ((s.status === "Deferred" && s.snoozed) || s.status === "Open" ||
        s.status === "Blocked"))
  ) v.push("I10");
  if (!(s.wake_to === "NoOne" || isAgent(s.wake_to))) v.push("AUX_wake_to_agent");
  if (s.status === "Deferred" && !(s.snoozed && !s.open_blocker)) v.push("E8_deferred_dated");
  if (
    !((s.status !== "InProgress" || s.started) &&
      (s.status !== "Hooked" || !s.started))
  ) v.push("E7_started_matches");
  return v;
}
