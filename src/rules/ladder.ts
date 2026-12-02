// The ladder driver (spec §3.5, design6b): routes ONE scene down rule store -> allow list / check
// -> Jev -> LLM judgment -> human gate by driving src/core/routing.ts `applyRouting` step by step.
// Every step goes through `Driver.apply`, which refuses what the verified model refuses and asserts
// the model's state invariants and transition properties after each step; a violation is a
// `LadderBug` and routeScene fails CLOSED to the gate. The driver does not write routing records
// (the callers do, under their locks); it writes only what a step itself logs: the `precedent`
// lookup (hit or miss) and the `jev` call.
//
// What it returns: a rule or Jev decision (`by`, `outcome`), or `{next: "judge" | "gate"}`: the
// scene needs the LLM step (a `WORK judge`) or a human gate. The LLM's own answer arrives later
// through `baton done`, which replays the model with `judgeStep` before it records anything.

import {
  applyRouting,
  ROUTING_INIT,
  type RoutingAction,
  type RoutingState,
  type Score,
  violatedInvariants,
  violatedTransitions,
} from "../core/routing.ts";
import { decideWithJev, type JevConfig, type JevPort } from "../classify/jev.ts";
import type { ActionLog, SceneEvent } from "../log/actions.ts";
import { ruleKey } from "./key.ts";
import { kindOf } from "./kinds.ts";
import { lookupLogged } from "./lookup.ts";
import type { Rule, RuleStore } from "./store.ts";

/** The model refused a step, or a step broke one of its properties: a bug, never a normal path. */
export class LadderBug extends Error {}

/** The one scene key of the model (`Key = 0..1`); real keys are mapped onto it. */
const K = 0;

/** Applies model actions and asserts the model's properties after each (see the file header). */
class Driver {
  s: RoutingState;
  constructor(init: Partial<RoutingState>) {
    this.s = {
      ...ROUTING_INIT,
      rule: { 0: false, 1: false },
      allow: { 0: false, 1: false },
      ...init,
    };
  }
  apply(a: RoutingAction): void {
    const r = applyRouting(this.s, a);
    if (!r.ok) throw new LadderBug(`the routing model refused a step: ${r.reason}`);
    const bad = [...violatedInvariants(r.state), ...violatedTransitions(this.s, r.state)];
    if (bad.length) throw new LadderBug(`the routing model's properties broke: ${bad.join(", ")}`);
    this.s = r.state;
  }
}

export interface LadderDeps {
  /** `precedent` and `jev` events are appended here. */
  log: ActionLog;
  rules: Pick<RuleStore, "lookup">;
  session: string;
  jev: { config: JevConfig; port: JevPort };
  /** A RULE_REVIEW is pending: no new ladder decision may start (the model refuses `scene`). */
  reviewPending: boolean;
}

export interface RouteOpts {
  /** The id named by the `precedent` event: the action the scene may become (null: none). */
  action: string | null;
  /**
   * Where the scene already stands: `judge` = a `WORK judge` is open (the rule store is looked
   * up again; Jev is not asked again); `gate` = it is past the LLM step or has an ASK (rule store
   * again, then the gate). Absent = a fresh scene, the whole ladder.
   */
  resume?: "judge" | "gate";
}

export type RouteResult =
  | { by: "rule"; outcome: string; rule: Rule; key: string }
  | { by: "jev"; outcome: string; key: string }
  | { next: "judge" | "gate"; key: string; key_text: string; note?: string };

/** Jev may be asked about a scene only with a valid yes/no mapping onto its closed answer set. */
export function jevMapOf(scene: SceneEvent): { yes: string; no: string } | undefined {
  const m = scene.jev_map;
  if (!m || typeof m.yes !== "string" || typeof m.no !== "string") return undefined;
  if (m.yes === m.no || !scene.answers.includes(m.yes) || !scene.answers.includes(m.no)) {
    return undefined;
  }
  return m;
}

/** A rule's outcome must be one of the scene's answers to decide it (the set is closed). */
export const outcomeFits = (scene: SceneEvent, outcome: string): boolean =>
  scene.answers.includes(outcome);

export async function routeScene(
  deps: LadderDeps,
  scene: SceneEvent,
  opts: RouteOpts,
): Promise<RouteResult> {
  if (deps.reviewPending) {
    // Not a LadderBug: failing closed to the gate would open a gate the model forbids too.
    throw new Error("routeScene called while a RULE_REVIEW is pending");
  }
  const kind = kindOf(scene.kind);
  const rk = await ruleKey(scene.kind, scene.scene);
  const look = await lookupLogged(deps.rules, deps.log, {
    session: deps.session,
    action: opts.action,
    kindName: scene.kind,
    scene: scene.scene,
  });
  const base = { key: rk.key, key_text: rk.key_text };
  if (look.hit && !outcomeFits(scene, look.rule!.outcome)) {
    // A rule that does not name one of the closed answers cannot decide this scene.
    return {
      next: "gate",
      ...base,
      note: `rule ${look.rule!.id} outcome is outside the scene's closed answer set`,
    };
  }
  const map = jevMapOf(scene);
  const jevOn = opts.resume === undefined && deps.jev.config.on && map !== undefined;
  try {
    const d = new Driver({ rule: { 0: look.hit, 1: false } });
    d.apply({ name: "set_jev", params: { on: jevOn } });
    d.apply({ name: "set_allow", params: { k: K, v: false } }); // no allow list in this build
    d.apply({ name: "scene", params: { k: kind, kk: K } });
    if (look.hit) {
      d.apply({ name: "rule_hit", params: {} });
      return { by: "rule", outcome: look.rule!.outcome, rule: look.rule!, key: rk.key };
    }
    d.apply({ name: "rule_miss", params: {} });
    for (let guard = 0; guard < 8; guard++) {
      switch (d.s.step) {
        case "CheckStep":
          d.apply({ name: "check", params: {} });
          break;
        case "GateStep":
          return { next: "gate", ...base };
        case "JevStep": {
          const v = await decideWithJev(
            { config: deps.jev.config, port: deps.jev.port, log: deps.log, session: deps.session },
            { kind: scene.kind, facts: scene.facts, key: rk.key },
          );
          const score: Score = v.verdict === "yes" ? "Yes" : v.verdict === "no" ? "No" : "Mid";
          d.apply({ name: "judge_input", params: { s: score, a: true, w: true } });
          d.apply({ name: "jev", params: {} });
          if (score !== "Mid") {
            return { by: "jev", outcome: score === "Yes" ? map!.yes : map!.no, key: rk.key };
          }
          break;
        }
        case "LlmStep":
          if (opts.resume !== "gate") return { next: "judge", ...base };
          // past the LLM step: the answer was outside the closed set
          d.apply({ name: "judge_input", params: { s: "Mid", a: false, w: true } });
          d.apply({ name: "llm", params: {} });
          break;
        default:
          throw new LadderBug(`the ladder stopped in step ${d.s.step}`);
      }
    }
    throw new LadderBug("the ladder did not reach a decision");
  } catch (e) {
    if (!(e instanceof LadderBug)) throw e;
    // fail closed: a human gate decides
    return { next: "gate", ...base, note: e.message };
  }
}

/**
 * The read-only prediction the notify path uses (no `precedent` or `jev` event, no port call):
 * `settled` = an active rule with a usable outcome decides the scene; otherwise where it goes.
 * A LowRisk scene with Jev on predicts `judge` (Jev cannot be asked read-only; if it decides, the
 * wake is not empty either, as the snapshot changes).
 */
export async function peekScene(
  rules: Pick<RuleStore, "lookup">,
  scene: SceneEvent,
  resume?: "judge" | "gate",
): Promise<"settled" | "judge" | "gate"> {
  const rk = await ruleKey(scene.kind, scene.scene);
  const rule = await rules.lookup(rk.key);
  if (rule && outcomeFits(scene, rule.outcome)) return "settled";
  if (rule) return "gate";
  const kind = kindOf(scene.kind);
  if (kind === "Approval" || kind === "Irreversible") return "gate";
  return resume === "gate" ? "gate" : "judge";
}

/**
 * Replay the model for an LLM answer, before anything is recorded: the scene must reach the LLM
 * step with no rule (so never an Approval or Irreversible kind), and an answer inside the closed
 * set routes it (`llm`, a review is raised) while one outside goes to the gate. Throws LadderBug.
 */
export function judgeStep(scene: SceneEvent, inSet: boolean): "routed" | "gate" {
  const d = new Driver({});
  d.apply({ name: "set_jev", params: { on: false } });
  d.apply({ name: "set_allow", params: { k: K, v: false } });
  d.apply({ name: "scene", params: { k: kindOf(scene.kind), kk: K } });
  d.apply({ name: "rule_miss", params: {} });
  if (d.s.step !== "LlmStep") {
    throw new LadderBug(`kind ${scene.kind} does not reach the LLM step (${d.s.step})`);
  }
  d.apply({ name: "judge_input", params: { s: "Mid", a: inSet, w: true } });
  d.apply({ name: "llm", params: {} });
  const after: RoutingState = d.s; // (re-read: `apply` moved the step)
  return after.step === "Idle" ? "routed" : "gate";
}
