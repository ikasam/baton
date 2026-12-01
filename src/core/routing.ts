// The decision ladder (spec §3.5), ported 1:1 from spec/routing.fsl: same enum values, field
// names and action names. Pure; the replay conformance test checks it against every vector of
// `fslc conformance spec/routing.fsl`.
//
// The model has two scene keys (`Key = 0..1`); the rule store maps real keys onto them. The
// judgment inputs (`jscore`, `lans`, `rvw`) are environment choices stored in the state, set only
// by `judge_input`. `by`, `tok` and `rop` are ghosts: no guard reads them.

export type Kind = "Approval" | "Irreversible" | "LowRisk" | "Reversible";
export const KINDS: readonly Kind[] = ["Approval", "Irreversible", "LowRisk", "Reversible"];

export type Step = "Idle" | "RuleStep" | "CheckStep" | "JevStep" | "LlmStep" | "GateStep";
export const STEPS: readonly Step[] = [
  "Idle",
  "RuleStep",
  "CheckStep",
  "JevStep",
  "LlmStep",
  "GateStep",
];

export type Score = "Yes" | "No" | "Mid";
export const SCORES: readonly Score[] = ["Yes", "No", "Mid"];

export type Answer = "Token" | "FreeText";
export const ANSWERS: readonly Answer[] = ["Token", "FreeText"];

/** The ladder operation a step performed (ghost, as L1 logs it). */
export type ROp =
  | "RNone"
  | "RScene"
  | "RRuleHit"
  | "RRuleMiss"
  | "RCheck"
  | "RJev"
  | "RLlm"
  | "RGate"
  | "RReview"
  | "RSetJev"
  | "RSetAllow"
  | "RJudgeInput"
  | "RElse";

export type Key = 0 | 1;
export const KEYS: readonly Key[] = [0, 1];

export interface RoutingState {
  step: Step;
  kind: Kind;
  key: Key;
  /** An active rule exists for the key. */
  rule: Record<Key, boolean>;
  /** Allow-list match or computed precondition holds (approvals). */
  allow: Record<Key, boolean>;
  /** Jev enabled for this profile. */
  jev_on: boolean;
  /** A RULE_REVIEW is pending. */
  rr: boolean;
  /** The key the pending RULE_REVIEW is about. */
  rr_key: Key;
  /** Jev's score for the current scene (environment input). */
  jscore: Score;
  /** The LLM's answer is inside the closed answer set (environment input). */
  lans: boolean;
  /** The RULE_REVIEW result is "rule" (environment input). */
  rvw: boolean;
  /** Ghost: the step that made the last decision (Idle = none yet). */
  by: Step;
  /** Ghost: the last gate answer was a fixed answer token. */
  tok: boolean;
  /** Ghost: the operation that produced this state. */
  rop: ROp;
}

export type RoutingAction =
  | { name: "scene"; params: { k: Kind; kk: Key } }
  | { name: "gate_answer"; params: { a: Answer } }
  | { name: "judge_input"; params: { s: Score; a: boolean; w: boolean } }
  | { name: "set_jev"; params: { on: boolean } }
  | { name: "set_allow"; params: { k: Key; v: boolean } }
  | {
    name: "rule_hit" | "rule_miss" | "check" | "jev" | "llm" | "rule_review" | "elsewhere";
    params: Record<string, never>;
  };

export type RoutingResult =
  | { ok: true; state: RoutingState }
  | { ok: false; reason: string };

/** The init block of the model. */
export const ROUTING_INIT: RoutingState = {
  step: "Idle",
  kind: "Reversible",
  key: 0,
  rule: { 0: false, 1: false },
  allow: { 0: false, 1: false },
  jev_on: true,
  rr: false,
  rr_key: 0,
  jscore: "Mid",
  lans: true,
  rvw: true,
  by: "Idle",
  tok: false,
  rop: "RNone",
};

/** The step `rule_miss` goes to (shared by the action and its outcome contract). */
function missTarget(kind: Kind, jevOn: boolean): Step {
  if (kind === "Approval") return "CheckStep";
  if (kind === "Irreversible") return "GateStep";
  if (kind === "LowRisk" && jevOn) return "JevStep";
  return "LlmStep";
}

/** Apply one action. `ok: false` is the model's `requires` failing (the state does not change). */
export function applyRouting(s: RoutingState, a: RoutingAction): RoutingResult {
  const refuse = (why: string): RoutingResult => ({
    ok: false,
    reason: `${a.name}: ${why} (step ${s.step})`,
  });
  const next = (change: Partial<RoutingState>): RoutingResult => ({
    ok: true,
    state: { ...s, rule: { ...s.rule }, allow: { ...s.allow }, ...change },
  });
  switch (a.name) {
    case "scene":
      if (s.step !== "Idle") return refuse("needs Idle");
      if (s.rr) return refuse("a RULE_REVIEW is pending");
      return next({ step: "RuleStep", kind: a.params.k, key: a.params.kk, rop: "RScene" });
    case "rule_hit":
      if (s.step !== "RuleStep") return refuse("needs RuleStep");
      if (!s.rule[s.key]) return refuse("no active rule for the key");
      return next({ step: "Idle", by: "RuleStep", rop: "RRuleHit" });
    case "rule_miss":
      if (s.step !== "RuleStep") return refuse("needs RuleStep");
      if (s.rule[s.key]) return refuse("an active rule exists for the key");
      return next({ step: missTarget(s.kind, s.jev_on), rop: "RRuleMiss" });
    case "check":
      if (s.step !== "CheckStep") return refuse("needs CheckStep");
      return next({
        step: s.allow[s.key] ? "Idle" : "GateStep",
        by: s.allow[s.key] ? "CheckStep" : s.by,
        rop: "RCheck",
      });
    case "jev":
      if (s.step !== "JevStep") return refuse("needs JevStep");
      return next({
        step: s.jscore === "Mid" ? "LlmStep" : "Idle",
        by: s.jscore === "Mid" ? s.by : "JevStep",
        rop: "RJev",
      });
    case "llm":
      if (s.step !== "LlmStep") return refuse("needs LlmStep");
      return next({
        step: s.lans ? "Idle" : "GateStep",
        by: s.lans ? "LlmStep" : s.by,
        rr: s.lans,
        rr_key: s.key,
        rop: "RLlm",
      });
    case "gate_answer": {
      if (s.step !== "GateStep") return refuse("needs GateStep");
      const open = a.params.a === "FreeText" && s.kind === "Approval";
      return next({
        step: open ? "GateStep" : "Idle",
        by: open ? s.by : "GateStep",
        tok: a.params.a === "Token",
        rr: !open,
        rr_key: s.key,
        rop: "RGate",
      });
    }
    case "rule_review":
      if (!s.rr) return refuse("no RULE_REVIEW pending");
      return {
        ok: true,
        state: {
          ...s,
          rule: { ...s.rule, [s.rr_key]: s.rule[s.rr_key] || s.rvw },
          allow: { ...s.allow },
          rr: false,
          rop: "RReview",
        },
      };
    case "judge_input":
      return next({
        jscore: a.params.s,
        lans: a.params.a,
        rvw: a.params.w,
        rop: "RJudgeInput",
      });
    case "set_jev":
      if (s.step !== "Idle") return refuse("needs Idle");
      return next({ jev_on: a.params.on, rop: "RSetJev" });
    case "set_allow":
      return next({ allow: { ...s.allow, [a.params.k]: a.params.v }, rop: "RSetAllow" });
    case "elsewhere":
      return next({ rop: "RElse" });
  }
}

/** The model's state invariants (`invariant D_*`) that `s` violates. */
export function violatedInvariants(s: RoutingState): string[] {
  const v: string[] = [];
  const { step, kind } = s;
  if (kind === "Approval" && (step === "JevStep" || step === "LlmStep")) {
    v.push("D_approval_no_jev_llm");
  }
  if (kind === "Irreversible" && !(step === "Idle" || step === "RuleStep" || step === "GateStep")) {
    v.push("D_irreversible_rule_or_gate");
  }
  if (step === "CheckStep" && kind !== "Approval") v.push("D_check_only_approval");
  if (step !== "Idle" && s.rr) v.push("D_review_between_decisions");
  if (step === "JevStep" && !(kind === "LowRisk" && s.jev_on)) v.push("D_jev_scope");
  if (
    (step === "CheckStep" || step === "JevStep" || step === "LlmStep" || step === "GateStep") &&
    s.rule[s.key]
  ) v.push("D_rule_first");
  return v;
}

/** The model's transition properties (`trans D_*`) that the step `old -> now` violates. */
export function violatedTransitions(old: RoutingState, now: RoutingState): string[] {
  const v: string[] = [];
  const decided = old.step !== "Idle" && now.step === "Idle";
  const sameRule = KEYS.every((k) => now.rule[k] === old.rule[k]);
  const sameAllow = KEYS.every((k) => now.allow[k] === old.allow[k]);
  const ok = (name: string, holds: boolean) => {
    if (!holds) v.push(name);
  };

  ok(
    "D_decided_by",
    !decided || (
      (old.kind === "Approval" &&
        (now.by === "RuleStep" || now.by === "CheckStep" || now.by === "GateStep")) ||
      (old.kind === "Irreversible" && (now.by === "RuleStep" || now.by === "GateStep")) ||
      (old.kind === "LowRisk" && now.by !== "CheckStep") ||
      (old.kind === "Reversible" &&
        (now.by === "RuleStep" || now.by === "LlmStep" || now.by === "GateStep"))
    ),
  );
  ok("D_by_is_step", !decided || now.by === old.step);
  ok("D_by_only_on_decision", now.by === old.by || decided);
  ok(
    "D_rule_decision_has_rule",
    !(old.step === "RuleStep" && now.step === "Idle") || old.rule[old.key],
  );
  ok(
    "D_allow_decides",
    !(old.step === "CheckStep" && now.step !== "CheckStep") ||
      ((now.step === "Idle") === old.allow[old.key]),
  );
  ok(
    "D_gate_reason",
    !(now.step === "GateStep" && old.step !== "GateStep") || (
      (old.step === "CheckStep" && now.kind === "Approval" && !now.allow[now.key]) ||
      (old.step === "RuleStep" && now.kind === "Irreversible") ||
      (old.step === "LlmStep" && (now.kind === "LowRisk" || now.kind === "Reversible"))
    ),
  );
  ok(
    "D_llm_entry",
    !(now.step === "LlmStep" && old.step !== "LlmStep") || (
      old.step === "JevStep" ||
      (old.step === "RuleStep" && (now.kind === "Reversible" || !now.jev_on))
    ),
  );
  ok(
    "D_approval_token",
    !(old.step === "GateStep" && old.kind === "Approval") ||
      now.step === "GateStep" || (now.step === "Idle" && now.tok),
  );
  ok(
    "D_llm_then_review",
    !(old.step === "LlmStep" && now.step === "Idle") || (now.rr && now.rr_key === old.key),
  );
  ok(
    "D_human_then_review",
    !(old.step === "GateStep" && now.step === "Idle") || (now.rr && now.rr_key === old.key),
  );
  ok("D_review_before_next", !old.rr || !(old.step === "Idle" && now.step === "RuleStep"));
  ok(
    "D_rule_writer",
    KEYS.every((k) => now.rule[k] === old.rule[k] || (old.rr && !now.rr && old.rr_key === k)),
  );

  // Outcome of each ladder step, on the executed operation.
  ok(
    "D_op_rule_hit",
    now.rop !== "RRuleHit" || (
      old.step === "RuleStep" && old.rule[old.key] && now.step === "Idle" && now.by === "RuleStep"
    ),
  );
  ok(
    "D_op_rule_miss",
    now.rop !== "RRuleMiss" || (
      old.step === "RuleStep" && !old.rule[old.key] &&
      now.step === missTarget(now.kind, old.jev_on)
    ),
  );
  ok(
    "D_op_check",
    now.rop !== "RCheck" ||
      (old.step === "CheckStep" && now.step === (old.allow[old.key] ? "Idle" : "GateStep")),
  );
  ok(
    "D_op_jev",
    now.rop !== "RJev" || (
      old.step === "JevStep" && (
        (old.jscore === "Mid" && now.step === "LlmStep") ||
        (old.jscore !== "Mid" && now.step === "Idle" && now.by === "JevStep")
      )
    ),
  );
  ok(
    "D_op_llm",
    now.rop !== "RLlm" || (
      old.step === "LlmStep" && (
        (old.lans && now.step === "Idle" && now.by === "LlmStep" && now.rr) ||
        (!old.lans && now.step === "GateStep")
      )
    ),
  );
  ok(
    "D_op_gate",
    now.rop !== "RGate" || (
      old.step === "GateStep" && (
        (now.tok && now.step === "Idle") ||
        (!now.tok && old.kind === "Approval" && now.step === "GateStep") ||
        (!now.tok && old.kind !== "Approval" && now.step === "Idle")
      )
    ),
  );
  ok(
    "D_op_review",
    now.rop !== "RReview" || (
      old.rr && !now.rr &&
      KEYS.every((k) => now.rule[k] === (old.rule[k] || (k === old.rr_key && old.rvw)))
    ),
  );
  ok(
    "D_op_scene",
    now.rop !== "RScene" || (
      old.step === "Idle" && !old.rr && now.step === "RuleStep" && now.rr === old.rr &&
      now.by === old.by
    ),
  );
  ok(
    "D_op_set_jev",
    now.rop !== "RSetJev" || (
      old.step === "Idle" && now.step === old.step && now.kind === old.kind &&
      now.key === old.key && now.rr === old.rr && now.by === old.by && sameRule && sameAllow
    ),
  );
  ok(
    "D_op_set_allow",
    now.rop !== "RSetAllow" || (
      now.step === old.step && now.jev_on === old.jev_on && now.rr === old.rr &&
      now.by === old.by && sameRule
    ),
  );
  ok(
    "D_op_input",
    now.rop !== "RJudgeInput" || (
      now.step === old.step && now.jev_on === old.jev_on && now.rr === old.rr &&
      now.by === old.by && sameRule && sameAllow
    ),
  );
  ok(
    "D_op_else",
    now.rop !== "RElse" || (
      now.step === old.step && now.kind === old.kind && now.key === old.key &&
      now.jev_on === old.jev_on && now.rr === old.rr && now.by === old.by &&
      now.jscore === old.jscore && now.lans === old.lans && now.rvw === old.rvw &&
      sameRule && sameAllow
    ),
  );
  ok("D_op_recorded", now.rop !== "RNone");
  ok(
    "D_inputs_by_env",
    (now.jscore === old.jscore && now.lans === old.lans && now.rvw === old.rvw) ||
      now.rop === "RJudgeInput",
  );
  return v;
}
