// The orchestrator's JUDGE step (spec §3.5, design6b): route the session's unrouted scenes down the
// ladder, oldest first, until one needs an ACTION: a `WORK judge` (the LLM step) or an ASK (the
// human gate). Scenes a rule or Jev decides need no action: they are recorded (`scene_routed`) and
// the loop goes on, so one `next` settles any number of those and issues at most ONE action.
//
// `write: true` is the `next` path: the ladder runs for real (logged `precedent` lookups, Jev
// calls, routing records, the close of a judge or ASK a rule settled meanwhile). `write: false` is
// the notify path: read-only, a prediction (`peekScene`), nothing written, no port called.

import type { JevConfig, JevPort } from "../classify/jev.ts";
import { APPROVAL_OPTIONS, LETTER_OPTIONS } from "../gate/template.ts";
import type { ActionLog, ActionRecord, LogEvent, SceneEvent } from "../log/actions.ts";
import { outcomeFits, peekScene, routeScene } from "../rules/ladder.ts";
import { kindOf } from "../rules/kinds.ts";
import type { RuleStore } from "../rules/store.ts";
import { type AskFacts, closeOnce, type FoundAsk, PRECEDENT_HIT } from "./gate_flow.ts";
import {
  foldScenes,
  judgeIntent,
  NONE_OF_THESE,
  pendingScenes,
  sceneKindProblem,
  sceneRef,
  type SceneState,
} from "./scene.ts";
import { ruleKey } from "../rules/key.ts";

/** A scene whose LLM judgment is due. */
export interface JudgeDue {
  scene: SceneEvent;
  key: string;
  key_text: string;
  /** The `WORK judge` already issued for it and not reported done: it is re-printed. */
  open?: ActionRecord;
  /** The id to issue a new `WORK judge` with (the precedent event of the lookup names it). */
  id?: string;
}

export interface SceneStep {
  judge?: JudgeDue;
  /** A scene routed to the gate: its ASK (new, or the one already open). */
  ask?: FoundAsk;
  /** The rule store (or the log) could not be read: no scene was routed past this point. */
  unavailable?: string;
  /** Scene events that are not valid: never routed. */
  invalid: { id: string; why: string }[];
  /** Ids of scenes unrouted when the pass started (the R14 snapshot lists them). */
  pending: string[];
  /** Of those, the ids the pass settled (a rule, Jev or a committed judgment) or found invalid. */
  settled: string[];
  /**
   * Read-only pass only: the id of an open judge whose answer was committed (`scene judged`) but
   * not yet routed or closed. A writing `next` finishes it, which raises its RULE_REVIEW; the
   * prediction must therefore say a review is due, not WAIT.
   */
  recoveringJudge?: string;
}

export interface SceneFlowDeps {
  log: ActionLog;
  rules: Pick<RuleStore, "lookup">;
  session: string;
  /**
   * The session names whose scenes this pass routes: `session` and the sessions whose work it
   * adopted (src/log/adopt.ts). Absent: only `session`. Records are still written under `session`.
   */
  owned?: ReadonlySet<string>;
  events: LogEvent[];
  actions: Map<string, ActionRecord>;
  newId(): string;
  /** Jev's config and port, read lazily: only a LowRisk scene needs them. */
  getJev(): Promise<{ config: JevConfig; port: JevPort }>;
  write: boolean;
}

/** The facts an ASK for a scene fixes: options are letters A.. for the answers in order. */
export function sceneAskFacts(scene: SceneEvent, key: string, key_text: string): AskFacts {
  const approval = kindOf(scene.kind) === "Approval";
  return {
    turn: sceneRef(scene.id),
    at: scene.at,
    kind: scene.kind,
    key,
    key_text,
    text_hash: null,
    options: approval ? [...APPROVAL_OPTIONS] : LETTER_OPTIONS.slice(0, scene.answers.length),
    approval,
    scene: {
      id: scene.id,
      fields: scene.scene,
      answers: [...scene.answers],
      facts: scene.facts,
    },
  };
}

export async function routeScenes(deps: SceneFlowDeps): Promise<SceneStep> {
  const fold = foldScenes(deps.events);
  const mine = deps.owned ?? new Set([deps.session]);
  const todo = pendingScenes(fold, mine);
  const step: SceneStep = {
    invalid: [...fold.invalid],
    pending: todo.map((s) => s.scene.id),
    settled: [],
  };
  // Read-only pass: a judge already routed by its OWN llm record but not yet closed (the crash
  // came after the routing record) is no longer an unrouted scene, yet a writing `next` closes it
  // and so raises the review it owes; the prediction must say so too.
  if (!deps.write) {
    for (const st of fold.states) {
      const j = st.openJudge;
      const r = st.routed;
      if (!mine.has(st.scene.session) || !j || !r || r.derived) continue;
      if (r.by === "llm" && r.action === j.id && r.outcome) {
        step.recoveringJudge = j.id;
        return step;
      }
    }
  }
  for (const st of todo) {
    const scene = st.scene;
    try {
      const bad = await sceneKindProblem(scene);
      if (bad) {
        step.invalid.push({ id: scene.id, why: bad });
        step.settled.push(scene.id);
        continue;
      }
      let resume: "judge" | "gate" | undefined = st.openJudge
        ? "judge"
        : st.toGate
        ? "gate"
        : undefined;
      // A judge whose answer was committed (its `scene judged` exec) but not yet routed or closed:
      // finish that judgment, never re-ask. A committed `none_of_these` goes on to the gate.
      if (st.openJudge) {
        const intent = judgeIntent(deps.events, st.openJudge.id);
        if (intent) {
          if (intent.answer === NONE_OF_THESE) {
            if (deps.write) await closeOnce(deps.log, st.openJudge.id, NONE_OF_THESE);
            resume = "gate";
          } else {
            if (deps.write) {
              await deps.log.sceneRouted({
                scene: scene.id,
                session: deps.session,
                by: "llm",
                outcome: intent.answer,
                action: st.openJudge.id,
              });
              await closeOnce(deps.log, st.openJudge.id, intent.answer);
            }
            step.settled.push(scene.id);
            if (!deps.write) step.recoveringJudge = st.openJudge.id;
            // the judgment raised its review: no further ladder decision starts in this pass
            return step;
          }
        }
      }
      const open = resume === "judge" ? st.openJudge : st.openAsk;
      const rk = await ruleKey(scene.kind, scene.scene);
      if (!deps.write) {
        const p = await peekScene(deps.rules, scene, resume);
        if (p === "settled") {
          step.settled.push(scene.id);
          continue;
        }
        if (p === "judge") {
          step.judge = { scene, key: rk.key, key_text: rk.key_text, open };
        } else {
          step.ask = askFor(st.openAsk, scene, rk, undefined);
        }
        return step;
      }
      let preId = open?.id ?? deps.newId();
      if (open && resume === "judge") {
        // A rule whose outcome is outside the answers sends the scene to the gate, replacing this
        // judge by an ASK: the precedent event must then name the ASK's id, not the judge's.
        const rule = await deps.rules.lookup(rk.key);
        if (rule && !outcomeFits(scene, rule.outcome)) preId = deps.newId();
      }
      const r = await routeScene(
        {
          log: deps.log,
          rules: deps.rules,
          session: deps.session,
          jev: await deps.getJev(),
          reviewPending: false,
        },
        scene,
        { action: preId, resume },
      );
      if ("by" in r) {
        // Re-read before writing: a judgment that routed this scene since the snapshot (its `done`
        // or a crash that wrote the routing but not the close) is never undone by a rule, and its
        // judge is never closed as `precedent_hit`.
        const now = foldScenes(await deps.log.events()).states.find((x) => x.scene.id === scene.id);
        if (now?.routed) {
          if (open) await closeOnce(deps.log, open.id, closeResultOf(now.routed, open));
          step.settled.push(scene.id);
          continue;
        }
        await deps.log.sceneRouted({
          scene: scene.id,
          session: deps.session,
          by: r.by,
          outcome: r.outcome,
          ...(r.by === "rule" ? { rule: r.rule.id } : {}),
        });
        // the judge or ASK that was open when a rule settled the scene is closed with it
        if (open) await closeOnce(deps.log, open.id, PRECEDENT_HIT);
        step.settled.push(scene.id);
        continue;
      }
      // A judge replaced by the gate (a rule outside its answers, or a ladder fault) made no
      // judgment: it is closed, the ASK takes over.
      if (r.next === "gate" && open && resume === "judge") {
        await closeOnce(deps.log, open.id, "superseded");
      }
      if (r.note) {
        try {
          await deps.log.exec({
            id: null,
            session: deps.session,
            command: `ladder_fallback ${scene.id}`,
            ok: false,
            detail: r.note.slice(0, 300),
          });
        } catch { /* recording must not break `next` */ }
      }
      if (r.next === "judge") {
        step.judge = {
          scene,
          key: r.key,
          key_text: r.key_text,
          open,
          id: open ? undefined : preId,
        };
      } else {
        // The ASK's id is the one the precedent event names. It is never a judge's id (the judge
        // is a different action).
        const askId = st.openAsk ? undefined : open && open.id === preId ? deps.newId() : preId;
        step.ask = askFor(st.openAsk, scene, r, askId);
      }
      return step;
    } catch (e) {
      step.unavailable = e instanceof Error ? e.message : String(e);
      return step;
    }
  }
  return step;
}

/** The result an open action of an already routed scene is closed with (its own judgment wins). */
function closeResultOf(routed: NonNullable<SceneState["routed"]>, open: ActionRecord): string {
  return open.kind === "WORK" && routed.by === "llm" && routed.action === open.id &&
      routed.outcome
    ? routed.outcome
    : "superseded";
}

/**
 * Close the open `WORK judge` of every scene of `session` that its OWN judgment already routed
 * (its `scene_routed` by `llm` names the judge): a crash between that record and the close left it
 * open. The close is the one `done` would have written, with the committed answer, so the review
 * the judgment owes is raised before anything else is decided. Under the gate lock; `next` only.
 */
export async function closeRoutedJudges(
  log: ActionLog,
  session: string | ReadonlySet<string>,
): Promise<string[]> {
  const closed: string[] = [];
  const mine = typeof session === "string" ? new Set([session]) : session;
  for (const st of foldScenes(await log.events()).states) {
    const j = st.openJudge;
    const r = st.routed;
    if (!mine.has(st.scene.session) || !j || !r || r.derived) continue;
    if (r.by === "llm" && r.action === j.id && r.outcome) {
      await closeOnce(log, j.id, r.outcome);
      closed.push(j.id);
    }
  }
  return closed;
}

function askFor(
  openAsk: ActionRecord | undefined,
  scene: SceneEvent,
  k: { key: string; key_text: string },
  askId: string | undefined,
): FoundAsk {
  const stored = (openAsk?.input as { ask?: AskFacts } | null | undefined)?.ask;
  if (openAsk && stored) return { facts: stored, open: openAsk };
  return { facts: sceneAskFacts(scene, k.key, k.key_text), askId };
}
