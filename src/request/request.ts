// The request lifecycle (spec §3.2 Request), ported 1:1 from spec/request.fsl: same enum values,
// field names and action names. Pure; the replay conformance test checks it against every
// vector of `fslc conformance spec/request.fsl`.
//
// The model abstracts the original criteria and due date to small integers (`crit`, `due`). Here
// they are type parameters: the conformance test instantiates them with numbers, the store with
// the real strings. The transition function never inspects them; it only keeps them fixed.

export type RequestStatus =
  | "NoReq"
  | "Received"
  | "Planned"
  | "Working"
  | "WaitingHuman"
  | "AwaitingAcceptance"
  | "Accepted"
  | "Rejected";

export const REQUEST_STATUSES: readonly RequestStatus[] = [
  "NoReq",
  "Received",
  "Planned",
  "Working",
  "WaitingHuman",
  "AwaitingAcceptance",
  "Accepted",
  "Rejected",
];

export interface RequestState<C = number, D = number> {
  st: RequestStatus;
  /** Original acceptance criteria: a fixed field written by RECEIVE. */
  crit: C;
  /** Original due date: a fixed field written by RECEIVE. */
  due: D;
  /** Rejections so far (a re-request for R1). */
  rejections: number;
  /** Entries into waiting_human: interventions (R3). */
  wh: number;
  /** Ghost: RECEIVE has run (it is the only creator). */
  received: boolean;
}

export type RequestAction<C = number, D = number> =
  | { name: "receive"; params: { c: C; d: D } }
  | {
    name:
      | "elsewhere"
      | "plan"
      | "start_work"
      | "wait_human"
      | "resume_work"
      | "submit"
      | "accept"
      | "reject"
      | "withdraw_accept"
      | "replan";
    params: Record<string, never>;
  };

export type RequestResult<C = number, D = number> =
  | { ok: true; state: RequestState<C, D> }
  | { ok: false; reason: string };

/** The init block of the model. */
export const REQUEST_INIT: RequestState<number, number> = {
  st: "NoReq",
  crit: 0,
  due: 0,
  rejections: 0,
  wh: 0,
  received: false,
};

const inc = (n: number) => (n >= 2 ? 2 : n + 1);

/** Apply one action. `ok: false` is the model's `requires` failing (the state does not change). */
export function applyRequest<C, D>(
  s: RequestState<C, D>,
  a: RequestAction<C, D>,
): RequestResult<C, D> {
  const need = (
    from: RequestStatus,
    to: RequestStatus,
    change: Partial<RequestState<C, D>> = {},
  ): RequestResult<C, D> =>
    s.st === from
      ? { ok: true, state: { ...s, st: to, ...change } }
      : { ok: false, reason: `${a.name}: request is ${s.st}, needs ${from}` };
  switch (a.name) {
    case "receive":
      return need("NoReq", "Received", {
        crit: a.params.c,
        due: a.params.d,
        received: true,
      });
    case "elsewhere":
      return { ok: true, state: { ...s } };
    case "plan":
      return need("Received", "Planned");
    case "start_work":
      return need("Planned", "Working");
    case "wait_human":
      return need("Working", "WaitingHuman", { wh: inc(s.wh) });
    case "resume_work":
      return need("WaitingHuman", "Working");
    case "submit":
      return need("Working", "AwaitingAcceptance");
    case "accept":
      return need("AwaitingAcceptance", "Accepted");
    case "reject":
      return need("AwaitingAcceptance", "Rejected", { rejections: inc(s.rejections) });
    case "withdraw_accept":
      return need("Accepted", "Rejected", { rejections: inc(s.rejections) });
    case "replan":
      return need("Rejected", "Planned");
  }
}

/** The model's state invariants (`invariant Q_*`) that `s` violates. */
export function violatedInvariants<C, D>(s: RequestState<C, D>): string[] {
  const v: string[] = [];
  if (s.st !== "NoReq" && !s.received) v.push("Q_created_by_receive");
  if (s.st === "NoReq" && !(s.wh === 0 && s.rejections === 0)) v.push("Q_no_counts_before_receive");
  if (s.st === "Rejected" && !(s.rejections >= 1)) v.push("Q_rejected_counted");
  if (s.st === "WaitingHuman" && !(s.wh >= 1)) v.push("Q_wh_counted");
  return v;
}

const EDGES: ReadonlyArray<readonly [RequestStatus, RequestStatus]> = [
  ["NoReq", "Received"],
  ["Received", "Planned"],
  ["Planned", "Working"],
  ["Working", "WaitingHuman"],
  ["WaitingHuman", "Working"],
  ["Working", "AwaitingAcceptance"],
  ["AwaitingAcceptance", "Accepted"],
  ["AwaitingAcceptance", "Rejected"],
  ["Accepted", "Rejected"],
  ["Rejected", "Planned"],
];

/** The model's transition properties (`trans Q_*`) that the step `old -> now` violates. */
export function violatedTransitions<C, D>(
  old: RequestState<C, D>,
  now: RequestState<C, D>,
): string[] {
  const v: string[] = [];
  const edgeOk = old.st === now.st || EDGES.some(([p, s]) => p === old.st && s === now.st);
  if (!edgeOk) v.push("Q_edges");
  if (old.st === "Accepted" && now.st !== "Accepted" && now.st !== "Rejected") {
    v.push("Q_accepted_leaves_only_rejected");
  }
  if (old.st !== "NoReq" && !(now.crit === old.crit && now.due === old.due)) {
    v.push("Q_fixed_fields");
  }
  if (now.st === "WaitingHuman" && old.st !== "WaitingHuman" && now.wh !== inc(old.wh)) {
    v.push("Q_wh_entry_counted");
  }
  if (now.wh !== old.wh && !(now.st === "WaitingHuman" && old.st === "Working")) {
    v.push("Q_wh_only_on_entry");
  }
  if (now.st === "Rejected" && old.st !== "Rejected" && now.rejections !== inc(old.rejections)) {
    v.push("Q_rejection_counted");
  }
  if (
    now.rejections !== old.rejections &&
    !(now.st === "Rejected" && (old.st === "AwaitingAcceptance" || old.st === "Accepted"))
  ) {
    v.push("Q_rejection_only_on_reject");
  }
  if (old.st === "NoReq" && now.st === "Received" && !(now.wh === 0 && now.rejections === 0)) {
    v.push("Q_receive_not_intervention");
  }
  return v;
}

export function isRequestStatus(v: unknown): v is RequestStatus {
  return typeof v === "string" && (REQUEST_STATUSES as readonly string[]).includes(v);
}
