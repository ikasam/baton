// Scenes (spec §3.5, design6b "A generic scene source"): the L1 `scene` events any component may
// record, and the pure fold that says where each one stands. A scene is UNROUTED until
//   - a `scene_routed` event exists for it, or
//   - a done `WORK judge` of it with an answer of its closed set exists (the judgment routed it), or
//   - a done ASK of it exists (`filled`: handed to a gate; `precedent_hit`: a rule settled it).
// A judge closed `none_of_these` does NOT route the scene: the answer was outside the closed set,
// so the scene goes on to the gate (`gate_bound`). Pure: no I/O except `recordScene`.

import type {
  ActionLog,
  IssuedEvent,
  LogEvent,
  SceneEvent,
  SceneRoutedEvent,
} from "../log/actions.ts";
import { sceneProblems } from "../log/actions.ts";
import { forbiddenReason } from "../core/sanitize.ts";
import { APPROVAL_OPTIONS, MAX_KEY_TEXT } from "../gate/template.ts";
import { ruleKey } from "../rules/key.ts";
import { kindOf } from "../rules/kinds.ts";

/** The answer that says none of the closed set fits: the scene goes to the human gate. */
export const NONE_OF_THESE = "none_of_these";

/** The ASK `detail` / `AskFacts.turn` of a scene (never equal to a human turn key). */
export const sceneRef = (id: string): string => `scene:${id}`;
export const isSceneRef = (ref: string): boolean => ref.startsWith("scene:");
export const sceneIdOf = (ref: string): string => ref.slice("scene:".length);

/** The exec command that records the LLM's answer for a scene BEFORE the routing record. */
export const judgedCommand = (scene: string, answer: string): string =>
  `scene judged ${scene} ${answer}`;

export type SceneInput = Omit<SceneEvent, "type" | "at">;

/**
 * Kind-aware problems a scene must not have, because its gate could never be created or its key
 * never stored: an approval kind is answered approve | reject only; the precedent key text must
 * fit a gate template and carry no path or secret. undefined = fine.
 */
export async function sceneKindProblem(e: SceneInput): Promise<string | undefined> {
  if (kindOf(e.kind) === "Approval") {
    const a = e.answers;
    if (a.length !== 2 || a[0] !== APPROVAL_OPTIONS[0] || a[1] !== APPROVAL_OPTIONS[1]) {
      return `kind ${e.kind} is an approval kind: its answers must be exactly [approve, reject]`;
    }
  }
  try {
    const k = await ruleKey(e.kind, e.scene);
    if (k.key_text.length > MAX_KEY_TEXT) return "the scene fields make a key longer than 1000";
    const bad = forbiddenReason(k.key_text);
    if (bad) return `the scene key ${bad}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return undefined;
}

/**
 * Validate and record a scene (the producers' entry point): shape and size (`sceneProblems`), the
 * kind-aware checks above, then `ActionLog.scene` (idempotent per id). Throws on a bad scene;
 * returns whether a new event was written.
 */
export async function recordScene(log: ActionLog, input: SceneInput): Promise<boolean> {
  const bad = await sceneKindProblem(input);
  if (bad) throw new Error(`bad scene: ${bad}`);
  return await log.scene(input);
}

export type ScenePhase = "unrouted" | "judging" | "gate_bound" | "routed";

export interface SceneState {
  scene: SceneEvent;
  phase: ScenePhase;
  /** Where it was routed (a `scene_routed` event, or derived from a done judge / ASK). */
  routed?: Pick<SceneRoutedEvent, "by" | "outcome" | "rule" | "gate" | "action"> & {
    derived?: boolean;
  };
  /** The `WORK judge` issued for it and not reported done. */
  openJudge?: IssuedEvent;
  /** The ASK issued for it and not reported done. */
  openAsk?: IssuedEvent;
  /** Past the LLM step: a judge was closed `none_of_these`, or an ASK was issued. */
  toGate: boolean;
}

export interface SceneFold {
  /** Valid scenes in record order (oldest first), by id. */
  states: SceneState[];
  /** Scene events that failed validation: never routed, named in a warning. */
  invalid: { id: string; why: string }[];
}

/** The committed answer of a `WORK judge` action (its `scene judged ...` exec), if recorded. */
export function judgeIntent(
  events: readonly LogEvent[],
  actionId: string,
): { scene: string; answer: string } | undefined {
  for (const e of events) {
    if (e.type !== "exec" || e.id !== actionId || !e.ok) continue;
    const m = /^scene judged (\S+) (\S+)$/.exec(e.command);
    if (m) return { scene: m[1], answer: m[2] };
  }
  return undefined;
}

export function foldScenes(events: readonly LogEvent[]): SceneFold {
  const scenes = new Map<string, SceneEvent>();
  const invalid: { id: string; why: string }[] = [];
  const routed = new Map<string, SceneRoutedEvent>();
  const issued = new Map<string, IssuedEvent>();
  const result = new Map<string, string>();
  const gateOf = new Map<string, string>();
  for (const e of events) {
    if (e.type === "scene") {
      if (scenes.has(e.id) || invalid.some((i) => i.id === e.id)) continue;
      const { type: _t, at: _a, ...body } = e;
      const why = sceneProblems(body);
      if (why.length) invalid.push({ id: e.id, why: why.join("; ") });
      else scenes.set(e.id, e);
    } else if (e.type === "scene_routed") {
      if (!routed.has(e.scene)) routed.set(e.scene, e);
    } else if (e.type === "issued") {
      issued.set(e.id, e);
    } else if (e.type === "done") {
      if (!result.has(e.id)) result.set(e.id, e.result);
    } else if (e.type === "exec" && e.id !== null && e.ok) {
      const m = /^gate open (\S+)$/.exec(e.command);
      if (m && !gateOf.has(e.id)) gateOf.set(e.id, m[1]);
    }
  }
  const states: SceneState[] = [];
  for (const scene of scenes.values()) {
    const ref = sceneRef(scene.id);
    const judges = [...issued.values()].filter((i) =>
      i.kind === "WORK" && i.detail === "judge" && i.task === scene.id
    );
    const asks = [...issued.values()].filter((i) => i.kind === "ASK" && i.detail === ref);
    const st: SceneState = { scene, phase: "unrouted", toGate: false };
    const r = routed.get(scene.id);
    if (r) {
      st.routed = { by: r.by, outcome: r.outcome, rule: r.rule, gate: r.gate, action: r.action };
    }
    for (const j of judges) {
      const res = result.get(j.id);
      if (res === undefined) st.openJudge = j;
      else if (res === NONE_OF_THESE) st.toGate = true;
      else if (!st.routed && scene.answers.includes(res)) {
        st.routed = { by: "llm", outcome: res, action: j.id, derived: true };
      }
    }
    for (const a of asks) {
      st.toGate = true;
      const res = result.get(a.id);
      if (res === undefined) st.openAsk = a;
      else if (!st.routed && res === "filled") {
        st.routed = { by: "gate", gate: gateOf.get(a.id), action: a.id, derived: true };
      } else if (!st.routed && res === "precedent_hit") {
        st.routed = { by: "rule", action: a.id, derived: true };
      }
    }
    st.phase = st.routed
      ? "routed"
      : st.openJudge
      ? "judging"
      : st.toGate
      ? "gate_bound"
      : "unrouted";
    states.push(st);
  }
  const at = (s: SceneState) => Date.parse(s.scene.at);
  states.sort((a, b) =>
    at(a) - at(b) || (a.scene.id < b.scene.id ? -1 : a.scene.id > b.scene.id ? 1 : 0)
  );
  return { states, invalid };
}

/**
 * The scenes of `session` (or of any session name of an owned set: the work it adopted) that are
 * not routed yet, oldest first.
 */
export const pendingScenes = (
  fold: SceneFold,
  session: string | ReadonlySet<string>,
): SceneState[] =>
  fold.states.filter((s) =>
    (typeof session === "string" ? s.scene.session === session : session.has(s.scene.session)) &&
    s.phase !== "routed"
  );

/** True when the scene exists and carries a routing (any `by`). */
export const sceneRouted = (events: readonly LogEvent[], id: string): SceneState["routed"] =>
  foldScenes(events).states.find((s) => s.scene.id === id)?.routed;
