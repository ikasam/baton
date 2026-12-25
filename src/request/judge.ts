// `baton done <WORK judge> --result <answer | none_of_these>` (spec §3.5 step 3): the LLM step of
// the ladder reports its answer. Everything runs under the ONE gate lock, and re-checks its premise
// when it runs (rules of the road 1-2, design6):
//
//   1. the scene is recorded and valid; the answer is inside the closed set or `none_of_these`;
//   2. a retry may only repeat the answer an earlier attempt committed (its `scene judged` exec);
//   3. a FRESH judgment (no intent yet): the scene is still unrouted, no review is pending, and the
//      rule store, looked up again (logged), still has no rule for the scene's key - a rule that
//      appeared meanwhile settles the scene instead (`precedent_hit`: no judgment, no review); a
//      rule whose outcome is outside the answers sends the scene to the gate, as routing does:
//      the done is refused and the judge superseded, nothing recorded as a judgment;
//   4. the routing model is replayed (`judgeStep`): a step it refuses fails the done, nothing
//      written;
//   5. INTENT FIRST: the exec `scene judged <scene> <answer>`, then the routing record
//      (`scene_routed` by `llm`, with the outcome), then the action is closed - last, so a crash
//      anywhere leaves a record that makes the retry finish, never redo or change, the judgment.
//
// An answer inside the set routes the scene and raises the review (src/core/review.ts: a done
// `WORK judge` with an answer). `none_of_these` routes nothing: the scene goes to the gate.

import type { ActionLog, ActionRecord } from "../log/actions.ts";
import { blocksNewDecision } from "../core/review.ts";
import { judgeStep, LadderBug, outcomeFits } from "../rules/ladder.ts";
import { lookupLogged } from "../rules/lookup.ts";
import type { RuleStore } from "../rules/store.ts";
import {
  closeOnce,
  fail,
  type FlowOutcome,
  type GateLock,
  PRECEDENT_HIT,
  underGateLock,
} from "./gate_flow.ts";
import { foldScenes, judgedCommand, judgeIntent, NONE_OF_THESE } from "./scene.ts";

export interface JudgeDoneDeps {
  log: ActionLog;
  rules: Pick<RuleStore, "lookup">;
  lock?: GateLock;
}

export function handleJudgeDone(
  deps: JudgeDoneDeps,
  a: ActionRecord,
  result: string,
): Promise<FlowOutcome> {
  return underGateLock(deps.lock, () => judgeDone(deps, a, result));
}

async function judgeDone(
  deps: JudgeDoneDeps,
  a: ActionRecord,
  result: string,
): Promise<FlowOutcome> {
  const events = await deps.log.events();
  const st = foldScenes(events).states.find((s) => s.scene.id === a.task);
  if (!st) return fail(`scene ${a.task} is not recorded (or not valid); the action stays open`);
  const scene = st.scene;
  const inSet = scene.answers.includes(result);
  if (!inSet && result !== NONE_OF_THESE) {
    return fail(
      `"${result}" is not an answer of scene ${scene.id} (one of: ${
        scene.answers.join(", ")
      }, ${NONE_OF_THESE})`,
    );
  }
  const intent = judgeIntent(events, a.id);
  if (intent && intent.answer !== result) {
    return fail(
      `this judgment is already committed as ${intent.answer} (\`${
        judgedCommand(scene.id, intent.answer)
      }\`); ` +
        `this retry names ${result}. Nothing was written: repeat ${intent.answer}`,
    );
  }
  if (!intent) {
    if (st.routed) {
      return fail(
        `scene ${scene.id} is already routed (by ${st.routed.by}${
          st.routed.outcome ? `: ${st.routed.outcome}` : ""
        }); nothing to judge`,
        true,
      );
    }
    if (blocksNewDecision(events, a.session)) {
      return fail("a RULE_REVIEW is pending: run `baton next` and finish it first");
    }
    // The premise of a judgment is that no rule decides the scene: one may have been written
    // since the judge was issued. Looked up now, under the lock, before anything is recorded.
    let r: Awaited<ReturnType<typeof lookupLogged>>;
    try {
      r = await lookupLogged(deps.rules, deps.log, {
        session: a.session,
        action: a.id,
        kindName: scene.kind,
        scene: scene.scene,
      });
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      return fail(`the rule store cannot be read (${m}); nothing was recorded, retry later`);
    }
    if (r.hit && !outcomeFits(scene, r.rule!.outcome)) {
      // The ladder sends this scene to the gate (a rule outside the closed set cannot decide it,
      // and no LLM judgment overrides a rule): the same here, nothing recorded as a judgment.
      return fail(
        `rule ${r.rule!.id} exists for scene ${scene.id} but its outcome is outside the scene's ` +
          `answers; the scene goes to the gate and no judgment is recorded`,
        true,
      );
    }
    if (r.hit) {
      await deps.log.sceneRouted({
        scene: scene.id,
        session: a.session,
        by: "rule",
        outcome: r.rule!.outcome,
        rule: r.rule!.id,
        action: a.id,
      });
      await closeOnce(deps.log, a.id, PRECEDENT_HIT);
      return {
        ok: true,
        closeAs: PRECEDENT_HIT,
        messages: [
          `scene ${scene.id} settled by rule ${r.rule!.id}: ${
            r.rule!.outcome
          }; no judgment recorded`,
        ],
      };
    }
  }
  try {
    judgeStep(scene, inSet);
  } catch (e) {
    if (!(e instanceof LadderBug)) throw e;
    return fail(`the ladder refuses this judgment: ${e.message}`);
  }
  if (!intent) {
    await deps.log.exec({
      id: a.id,
      session: a.session,
      command: judgedCommand(scene.id, result),
      ok: true,
      detail: scene.id,
    });
  }
  if (!inSet) {
    await closeOnce(deps.log, a.id, NONE_OF_THESE, "agent");
    return {
      ok: true,
      closeAs: NONE_OF_THESE,
      messages: [`scene ${scene.id}: none of the answers fit; it goes to the gate (no review)`],
    };
  }
  await deps.log.sceneRouted({
    scene: scene.id,
    session: a.session,
    by: "llm",
    outcome: result,
    action: a.id,
  });
  await closeOnce(deps.log, a.id, result, "agent");
  return {
    ok: true,
    closeAs: result,
    messages: [`scene ${scene.id} judged ${result}; a RULE_REVIEW follows`],
  };
}
