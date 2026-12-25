// The orchestrator's gate flow (spec §3.3 ASK / RULE_REVIEW, §3.5, design6): everything between
// "a human turn was classified `other`" and "the answered gate became a rule", as functions the
// CLI wires. No function here reads the task store before RECEIVE and the stop were decided (the
// caller orders that); every write re-checks its premise and a retry writes only what is missing.
//
//   findAsk             the `other` turn that needs an ASK; the precedent lookup (always logged on
//                       the `next` path); a HIT records the turn as handled and writes no gate
//   syncGateClosures    a gate closed outside baton (`bd close`) is recorded once as `gate_closed`
//   handleAskDone       `baton done <ASK> --result filled --file F`: validate, create the gate
//   receiveAnswer       RECEIVE `answer:<gate> --answer <token>`: the user's answer
//   handleRuleReviewDone  `baton done <RULE_REVIEW> --result rule|no_rule [--file F]`: post, write rule

import type { ActionLog, ActionRecord, DoneBy, LogEvent } from "../log/actions.ts";
import { lookupLogged } from "../rules/lookup.ts";
import { blocksNewDecision, pendingReview } from "../core/review.ts";
import type { GateStore } from "../gate/store.ts";
import { forbiddenReason, parseGateFile } from "../gate/template.ts";
import { ruleKey, type Scene } from "../rules/key.ts";
import type { Rule, RuleStore } from "../rules/store.ts";
import { OTHER_HANDLED, pendingOther } from "./other.ts";
import { foldScenes, isSceneRef, sceneIdOf, type SceneState } from "./scene.ts";

/** What the flow needs of the gate store (the real one is `GateStore`; tests inject a fake). */
export type GatePort = Pick<
  GateStore,
  "open" | "get" | "list" | "answer" | "postAccepted" | "postReview"
>;

/** The decision kind name of an `other` turn (src/rules/kinds.ts: unknown = Irreversible, a gate). */
export const OTHER_KIND = "receive_other";
/** The options of an `other` gate: the agent describes two ways to proceed (fixed by baton). */
export const ASK_OPTIONS: readonly string[] = ["A", "B"];
/** Who answers a gate through baton. */
export const GATE_ACTOR = "user";

/** What an ASK action fixes before the agent writes anything (stored in its `input.ask`). */
export interface AskFacts {
  /**
   * What the ASK is about: a human turn key, or `scene:<id>` (src/request/scene.ts) for a scene the
   * ladder routed to the gate. It is the ASK action's `detail`.
   */
  turn: string;
  at: string;
  kind: string;
  key: string;
  key_text: string;
  text_hash: string | null;
  /**
   * The command and its first argument word of an allowlisted slash-command turn (bt-rcq.53): the
   * ASK's precedent key is then `{command, arg}`, and the turn's `text_hash` is the second key
   * looked up. Absent for every other turn.
   */
  command?: string;
  arg?: string;
  options: string[];
  approval: boolean;
  /**
   * Set for a scene: its id, the fixed fields the precedent key was made of, and the closed answer
   * set. Gate option letter A, B, ... stands for answers[0], answers[1], ... (an approval gate:
   * approve, reject = the two answers).
   */
  scene?: { id: string; fields: Scene; answers: string[]; facts: Record<string, string> };
}

/** What identifies a human turn to the rule store (the audit's `human_turn` fields). */
export interface TurnIdentity {
  text_hash?: string | null;
  command?: string;
  arg?: string;
}

/**
 * The scenes whose keys can settle a human turn, most specific first: `{command, arg}` of an
 * allowlisted slash command (bt-rcq.53), then `{text_hash}`; the turn id only when neither exists.
 * The first one is the key an ASK carries (and so the key of the rule its review writes).
 */
export const turnScenes = (t: TurnIdentity | undefined, turn: string): Scene[] => {
  const out: Scene[] = [];
  if (t?.command && t.arg) out.push({ command: t.command, arg: t.arg });
  if (t?.text_hash) out.push({ text_hash: t.text_hash });
  return out.length ? out : [{ turn }];
};

/** The scenes an ASK's facts stand for (a scene ASK: its fixed fields; a human turn: turnScenes). */
const askScenes = (facts: AskFacts, turn: string): Scene[] =>
  facts.scene ? [facts.scene.fields] : turnScenes(facts, turn);

/** Look the scenes up in order, logging each lookup; stops at the first HIT (else the last MISS). */
async function lookupScenes(
  rules: Pick<RuleStore, "lookup">,
  log: Pick<ActionLog, "precedent">,
  q: { session: string; action: string | null; kindName: string },
  scenes: readonly Scene[],
): Promise<Awaited<ReturnType<typeof lookupLogged>>> {
  let r: Awaited<ReturnType<typeof lookupLogged>> | undefined;
  for (const scene of scenes) {
    r = await lookupLogged(rules, log, { ...q, scene });
    if (r.hit) return r;
  }
  return r!;
}

/** The same without logging: does any of the scenes have a rule. */
async function anyRule(
  rules: Pick<RuleStore, "lookup">,
  kindName: string,
  scenes: readonly Scene[],
): Promise<boolean> {
  for (const scene of scenes) {
    if ((await rules.lookup((await ruleKey(kindName, scene)).key)) !== undefined) return true;
  }
  return false;
}

/** The state of the scene an ASK ref names (undefined for a turn ref or an unknown scene). */
const sceneOfRef = (events: readonly LogEvent[], ref: string): SceneState | undefined =>
  isSceneRef(ref)
    ? foldScenes(events).states.find((s) => s.scene.id === sceneIdOf(ref))
    : undefined;

export interface FoundAsk {
  facts: AskFacts;
  /** The ASK action already issued for the turn and not reported done: it is re-printed. */
  open?: ActionRecord;
  /** The id to issue a new ASK with (the precedent event of the lookup names it). */
  askId?: string;
}

export interface FindAskDeps {
  log: ActionLog;
  rules: Pick<RuleStore, "lookup">;
  session: string;
  /**
   * The session names whose `other` turns this session asks about: itself and the sessions whose
   * work it adopted (src/log/adopt.ts). Absent: only `session`. Records are written under `session`.
   */
  owned?: ReadonlySet<string>;
  events: LogEvent[];
  actions: Map<string, ActionRecord>;
  turns: Map<string, { at: string } & TurnIdentity>;
  /** True on the `next` path: the lookup is logged and a HIT is recorded. False: read-only. */
  write: boolean;
  newId(): string;
}

/**
 * The result an ASK is closed with when the rule store settled its turn (a rule appeared while the
 * ASK was open). Written by baton only; it is one of the ASK's accepted results.
 */
export const PRECEDENT_HIT = "precedent_hit";

/**
 * The turn (or scene) was already recorded handled by any path: a settlement is never written
 * twice. A turn: the handled exec; a scene: any routing of it (src/request/scene.ts).
 */
const turnHandled = (events: readonly LogEvent[], turn: string): boolean =>
  isSceneRef(turn)
    ? sceneOfRef(events, turn)?.routed !== undefined
    : events.some((e) => e.type === "exec" && e.ok && e.command === `${OTHER_HANDLED} ${turn}`);

/** The ASK's subject still needs an answer: an unresolved `other` turn, or an unrouted scene. */
const subjectOpen = (events: readonly LogEvent[], ref: string): boolean => {
  if (!isSceneRef(ref)) return pendingOther([...events]).some((p) => p.turn === ref);
  const s = sceneOfRef(events, ref);
  return !!s && s.routed === undefined;
};

/** The rule that settled `turn` (the handled exec carries `{rule, outcome}`), if one did. */
function ruleSettlement(
  events: readonly LogEvent[],
  turn: string,
): { rule: string; outcome: string } | undefined {
  if (isSceneRef(turn)) {
    const r = sceneOfRef(events, turn)?.routed;
    return r?.by === "rule" && r.rule && r.outcome
      ? { rule: r.rule, outcome: r.outcome }
      : undefined;
  }
  for (const e of events) {
    if (
      e.type !== "exec" || !e.ok || e.id !== null || e.command !== `${OTHER_HANDLED} ${turn}` ||
      !e.detail
    ) continue;
    try {
      const d = JSON.parse(e.detail) as { rule?: unknown; outcome?: unknown };
      if (typeof d.rule === "string" && typeof d.outcome === "string") {
        return { rule: d.rule, outcome: d.outcome };
      }
    } catch { /* a gate:<id> detail */ }
  }
  return undefined;
}

/** Record `turn` as settled by a rule once (no write when it is already handled). */
async function settleByRule(
  log: ActionLog,
  session: string,
  turn: string,
  rule: { id: string; outcome: string } | undefined,
): Promise<void> {
  if (turnHandled(await log.events(), turn)) return;
  if (isSceneRef(turn)) {
    await log.sceneRouted({
      scene: sceneIdOf(turn),
      session,
      by: "rule",
      ...(rule ? { outcome: rule.outcome, rule: rule.id } : {}),
    });
    return;
  }
  await log.exec({
    id: null,
    session,
    command: `${OTHER_HANDLED} ${turn}`,
    ok: true,
    detail: JSON.stringify({ rule: rule?.id, outcome: rule?.outcome }),
  });
}

/** Close an action unless it is already closed (a retry never closes twice). */
export async function closeOnce(
  log: ActionLog,
  id: string,
  result: string,
  by?: DoneBy,
): Promise<void> {
  if (!(await log.actions()).get(id)?.done_at) await log.done(id, result, by);
}

const byAt = (a: { at: string; turn: string }, b: { at: string; turn: string }) =>
  a.at < b.at ? -1 : a.at > b.at ? 1 : a.turn < b.turn ? -1 : a.turn > b.turn ? 1 : 0;

/**
 * The first `other` turn of the session that needs an ASK, or an ASK already open for it. A fresh
 * turn goes through the rule store first: a HIT writes no gate (on the `next` path the lookup is
 * logged and the turn recorded as handled with the rule id) and the next turn is considered; a MISS
 * is the ASK. A rule store that cannot be read is reported, never read as a miss.
 */
export async function findAsk(
  deps: FindAskDeps,
): Promise<{ found?: FoundAsk; unavailable?: string }> {
  const mine = deps.owned ?? new Set([deps.session]);
  const pending = pendingOther(deps.events).filter((p) => mine.has(p.session)).sort(byAt);
  for (const p of pending) {
    const asks = [...deps.actions.values()].filter((a) => a.kind === "ASK" && a.detail === p.turn);
    const open = asks.find((a) => !a.done_at);
    const stored = (open?.input as { ask?: AskFacts } | null | undefined)?.ask;
    if (open && stored) {
      // An open ASK is not re-offered on trust: the rule store is consulted again, because a gate
      // of the same key may have been answered and reviewed since it was issued (R4). A HIT settles
      // the turn as a fresh hit does and closes the ASK; a MISS re-offers it.
      const ot = deps.turns.get(p.turn);
      const oscenes = turnScenes({
        text_hash: ot?.text_hash ?? stored.text_hash,
        command: ot?.command ?? stored.command,
        arg: ot?.arg ?? stored.arg,
      }, p.turn);
      try {
        if (!deps.write) {
          if (await anyRule(deps.rules, stored.kind, oscenes)) continue;
          return { found: { facts: stored, open } };
        }
        const r = await lookupScenes(deps.rules, deps.log, {
          session: deps.session,
          action: open.id,
          kindName: stored.kind,
        }, oscenes);
        if (!r.hit) return { found: { facts: stored, open } };
        await settleByRule(deps.log, deps.session, p.turn, r.rule);
        await closeOnce(deps.log, open.id, PRECEDENT_HIT);
        continue;
      } catch (e) {
        return { unavailable: e instanceof Error ? e.message : String(e) };
      }
    }
    if (asks.some((a) => a.result === "filled" || a.result === PRECEDENT_HIT)) continue; // resolved
    const t = deps.turns.get(p.turn);
    const scenes = turnScenes(t, p.turn);
    try {
      const k = await ruleKey(OTHER_KIND, scenes[0]);
      const hitNow = await anyRule(deps.rules, OTHER_KIND, scenes);
      const askId = deps.write && !hitNow ? deps.newId() : undefined;
      let hit = hitNow;
      let ruleId: string | undefined;
      let outcomeOfRule: string | undefined;
      if (deps.write) {
        const r = await lookupScenes(deps.rules, deps.log, {
          session: deps.session,
          action: askId ?? null,
          kindName: OTHER_KIND,
        }, scenes);
        hit = r.hit;
        ruleId = r.rule?.id;
        outcomeOfRule = r.rule?.outcome;
      }
      if (hit) {
        if (deps.write) {
          await settleByRule(deps.log, deps.session, p.turn, {
            id: ruleId!,
            outcome: outcomeOfRule!,
          });
        }
        continue;
      }
      return {
        found: {
          askId,
          facts: {
            turn: p.turn,
            at: t?.at ?? p.at,
            kind: OTHER_KIND,
            key: k.key,
            key_text: k.key_text,
            text_hash: t?.text_hash ?? null,
            ...(t?.command && t.arg ? { command: t.command, arg: t.arg } : {}),
            options: [...ASK_OPTIONS],
            approval: false,
          },
        },
      };
    } catch (e) {
      return { unavailable: e instanceof Error ? e.message : String(e) };
    }
  }
  return {};
}

/** True when a gate was ever opened through baton (no gate: nothing to read in the task store). */
export const gatesEverOpened = (events: readonly LogEvent[]): boolean =>
  events.some((e) => e.type === "exec" && e.ok && e.command.startsWith("gate open "));

/**
 * Read the gates; when `write`, record every gate closed without a `gate_closed` event: one that
 * baton closed (valid, answered: its append was lost) as `source: baton`, one closed outside baton
 * as `source: external`, token `unknown`. One event per gate id; the event's session is the one
 * that issued the gate's ASK. Returns the ids of the gates still waiting for the user.
 */
export async function syncGateClosures(deps: {
  log: ActionLog;
  gates: Pick<GatePort, "list">;
  session: string;
  events: LogEvent[];
  actions: Map<string, ActionRecord>;
  write: boolean;
}): Promise<string[]> {
  const views = await deps.gates.list();
  const logged = new Set<string>();
  for (const e of deps.events) if (e.type === "gate_closed") logged.add(e.gate);
  if (deps.write) {
    for (const v of views) {
      if (v.beadsStatus !== "closed" || !/^ASK:.+/.test(v.createdBy) || logged.has(v.id)) continue;
      const byBaton = v.valid && v.state === "answered" && !!v.answer;
      await deps.log.gateClosed({
        gate: v.id,
        session: deps.actions.get(v.createdBy.slice(4))?.session ?? deps.session,
        token: byBaton ? v.answer! : "unknown",
        actor: byBaton ? v.answeredBy ?? GATE_ACTOR : GATE_ACTOR,
        source: byBaton ? "baton" : "external",
      });
      logged.add(v.id);
    }
  }
  return views.filter((v) => v.valid && v.state === "open").map((v) => v.id).sort();
}

export type FlowOutcome =
  | { ok: true; messages: string[]; closeAs?: string }
  | { ok: false; error: string; supersede?: boolean };

export const fail = (error: string, supersede = false): FlowOutcome => ({
  ok: false,
  error,
  supersede,
});

/** Takes the ONE gate lock (`<state dir>/locks/gate.lock`); the result releases it. */
export type GateLock = () => Promise<() => Promise<void>>;

/**
 * Run `fn` holding the gate lock, so a re-check and the write after it are atomic with respect to
 * the other gate writers (two `done filled` of one ASK, two reviews). A lock that cannot be taken
 * writes nothing and says so.
 */
export async function underGateLock(
  lock: GateLock | undefined,
  fn: () => Promise<FlowOutcome>,
): Promise<FlowOutcome> {
  if (!lock) return await fn();
  let release: () => Promise<void>;
  try {
    release = await lock();
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    return fail(`the gate lock could not be taken (${m}); nothing was written, retry`);
  }
  try {
    return await fn();
  } finally {
    await release().catch(() => {});
  }
}

/** An exec event of this action with this command already exists (a retry must not repeat it). */
const hasExec = (events: readonly LogEvent[], id: string, prefix: string): boolean =>
  events.some((e) => e.type === "exec" && e.id === id && e.command.startsWith(prefix));

// ---- ASK -------------------------------------------------------------------------------------

export interface AskDoneDeps {
  log: ActionLog;
  gates: GatePort;
  /** The rule store: the precedent is re-checked before a gate is created. */
  rules: Pick<RuleStore, "lookup">;
  readFile(path: string): Promise<string>;
  /** The one gate lock (see `GateLock`); absent in a single-process caller. */
  lock?: GateLock;
}

/**
 * `done <ASK> --result filled --file F`, under the gate lock. An ASK whose OWN gate (created by
 * `ASK:<this id>`, valid or closed outside baton) exists only completes the missing records
 * (`gate open`, handled) and never creates a second gate: that is the retry of a crash after the
 * create. Otherwise the premises are re-checked now: the turn is still unresolved and no review is
 * pending (no new ladder decision starts then); the lifecycle stop does not block it. The rule
 * store is looked up again (logged) before any gate: a HIT settles the turn, creates no gate and
 * closes the action with `precedent_hit` (`closeAs`; closed here, under the lock). The gate is
 * created per ASK action id, then logged, then the turn is recorded as handled; the caller closes
 * the action last.
 */
export function handleAskDone(
  deps: AskDoneDeps,
  a: ActionRecord,
  file: string | undefined,
): Promise<FlowOutcome> {
  return underGateLock(deps.lock, () => askDone(deps, a, file));
}

async function askDone(
  deps: AskDoneDeps,
  a: ActionRecord,
  file: string | undefined,
): Promise<FlowOutcome> {
  const facts = (a.input as { ask?: AskFacts } | null)?.ask;
  const turn = a.detail;
  if (!facts || !turn) return fail("this ASK carries no facts; the action stays open");
  const mine = (await deps.gates.list()).filter((g) => g.createdBy === `ASK:${a.id}`);
  if (mine.length > 1) {
    return fail(`ASK ${a.id} already has ${mine.length} gate tasks; nothing created`);
  }
  if (mine.length === 1) {
    const g = mine[0];
    await completeAsk(deps.log, a, turn, g.id);
    return { ok: true, messages: [`gate ${g.id} already exists for the user`] };
  }
  const events = await deps.log.events();
  // A retry of a settlement by rule: the turn is already recorded, only the close can be missing.
  const settled = ruleSettlement(events, turn);
  if (settled) {
    await closeOnce(deps.log, a.id, PRECEDENT_HIT);
    return {
      ok: true,
      closeAs: PRECEDENT_HIT,
      messages: [
        `turn ${turn} settled by rule ${settled.rule}: ${settled.outcome}; no gate created`,
      ],
    };
  }
  const own = isSceneRef(turn)
    ? sceneOfRef(events, turn)?.routed?.action === a.id
    : hasExec(events, a.id, `${OTHER_HANDLED} `);
  if (!own && !subjectOpen(events, turn)) {
    return fail(`turn ${turn} is already resolved; nothing to ask`, true);
  }
  if (!own && blocksNewDecision(events, a.session)) {
    return fail("a RULE_REVIEW is pending: run `baton next` and finish it first");
  }
  if (!own) {
    // The premise of an ASK is that no rule decides the turn: a rule may have been written since
    // the ASK was issued (another gate of the same key was answered and reviewed). Looked up now,
    // under the lock, before any gate exists; a HIT creates no gate (R4).
    let r: Awaited<ReturnType<typeof lookupLogged>>;
    try {
      r = await lookupScenes(deps.rules, deps.log, {
        session: a.session,
        action: a.id,
        kindName: facts.kind,
      }, askScenes(facts, turn));
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      return fail(`the rule store cannot be read (${m}); no gate was created, retry later`);
    }
    // (a scene's rule decides it only with an outcome inside the scene's closed answer set)
    if (r.hit && (!facts.scene || facts.scene.answers.includes(r.rule!.outcome))) {
      await settleByRule(deps.log, a.session, turn, r.rule);
      await closeOnce(deps.log, a.id, PRECEDENT_HIT);
      return {
        ok: true,
        closeAs: PRECEDENT_HIT,
        messages: [
          `turn ${turn} settled by rule ${r.rule!.id}: ${r.rule!.outcome}; no gate created`,
        ],
      };
    }
  }
  if (file === undefined) return fail("ASK needs --file <gate json>");
  const parsed = await parseGateFile(await deps.readFile(file), {
    options: facts.options,
    approval: facts.approval,
    kind: facts.kind,
    key_text: facts.key_text,
  });
  if (!parsed.ok) return fail(`bad gate file: ${parsed.errors.join("; ")}`);
  const out = await deps.gates.open({ action: a.id, template: parsed.template });
  if (!out.ok) return fail(out.reason);
  const gate = out.view.id;
  await completeAsk(deps.log, a, turn, gate);
  return {
    ok: true,
    messages: [`gate ${gate} ${out.created ? "created" : "already exists"} for the user`],
  };
}

/** Write the records of an ASK whose gate exists that are still missing (never twice). */
async function completeAsk(
  log: ActionLog,
  a: ActionRecord,
  turn: string,
  gate: string,
): Promise<void> {
  const now = await log.events();
  if (!hasExec(now, a.id, "gate open ")) {
    await log.exec({ id: a.id, session: a.session, command: `gate open ${gate}`, ok: true });
  }
  if (isSceneRef(turn)) {
    // the scene is handed to the gate: its routing record (the gate's answer is the outcome)
    await log.sceneRouted({
      scene: sceneIdOf(turn),
      session: a.session,
      by: "gate",
      gate,
      action: a.id,
    });
  } else if (!hasExec(now, a.id, `${OTHER_HANDLED} `)) {
    await log.exec({
      id: a.id,
      session: a.session,
      command: `${OTHER_HANDLED} ${turn}`,
      ok: true,
      detail: `gate:${gate}`,
    });
  }
}

// ---- the user's answer (RECEIVE answer:<gate>) ---------------------------------------------------

/**
 * Close the gate with the user's token. A token outside the gate's options leaves it open: on an
 * approval gate baton posts the accepted tokens once; on any other gate the reply is a comment.
 * Either way the RECEIVE is refused and stays open (it is the agent's to reclassify), and no
 * reference is recorded, so no review is raised for a gate that was not answered.
 */
export function receiveAnswer(
  deps: { log: ActionLog; gates: GatePort; lock?: GateLock },
  a: ActionRecord,
  gateId: string,
  token: string | undefined,
): Promise<FlowOutcome> {
  return underGateLock(deps.lock, () => answerUnderLock(deps, a, gateId, token));
}

async function answerUnderLock(
  deps: { log: ActionLog; gates: GatePort },
  a: ActionRecord,
  gateId: string,
  token: string | undefined,
): Promise<FlowOutcome> {
  if (token === undefined || token.trim() === "") {
    return fail(`answer:${gateId} needs --answer <token> (one of the gate's answer tokens)`);
  }
  const g = await deps.gates.get(gateId);
  if (!g) return fail(`gate ${gateId} not found`);
  if (!g.valid) {
    return fail(
      `${gateId} is not a gate that is open for an answer (${g.problems.join("; ")}); ` +
        `report the turn as comment:${gateId} or other`,
    );
  }
  if (g.state === "open" && !g.options.includes(token)) {
    if (g.approval) {
      await deps.gates.postAccepted(g.id);
      return fail(
        `"${token}" is not an answer of approval gate ${g.id}: it stays open and baton posted the ` +
          `accepted tokens (${g.options.join(", ")}) on it once. Report the turn as ` +
          `comment:${g.id} (or other) instead`,
      );
    }
    return fail(
      `"${token}" is not an answer of gate ${g.id} (one of: ${g.options.join(", ")}): free text ` +
        `to a gate is a comment; report the turn as comment:${g.id}`,
    );
  }
  // An answer to a gate that is already answered is only an idempotent retry of the SAME answer
  // (same token, same actor). Anything else is refused BEFORE an intent is recorded, so the
  // RECEIVE can still be corrected to another gate or token.
  if (g.state === "answered" && (g.answer !== token || g.answeredBy !== GATE_ACTOR)) {
    return fail(
      `gate ${g.id} is already answered (${g.answer ?? "?"}); report the turn as comment:${g.id} ` +
        `or answer another gate`,
    );
  }
  // One RECEIVE answers ONE gate with ONE token. The intent is recorded before the gate is
  // written (after the premise checks above, so a refused answer leaves none): a retry of the same
  // action with another gate or token is refused, never applied as a second answer.
  const prior = (await deps.log.events()).find((e): e is Extract<LogEvent, { type: "exec" }> =>
    e.type === "exec" && e.id === a.id && e.ok && e.command.startsWith("gate answer ")
  );
  if (prior && prior.command !== `gate answer ${g.id} ${token}`) {
    return fail(
      `this RECEIVE already answered a gate (\`${prior.command}\`); one turn answers one gate: ` +
        `nothing was written for ${g.id}. Finish it with the same gate and token`,
    );
  }
  if (!prior) {
    await deps.log.exec({
      id: a.id,
      session: a.session,
      command: `gate answer ${g.id} ${token}`,
      ok: true,
    });
  }
  const out = await deps.gates.answer(g.id, token, GATE_ACTOR);
  if (!out.ok) return fail(out.reason);
  const events = await deps.log.events();
  if (!events.some((e) => e.type === "gate_closed" && e.gate === g.id)) {
    await deps.log.gateClosed({
      gate: g.id,
      session: a.session,
      token,
      actor: GATE_ACTOR,
      source: "baton",
    });
  }
  return { ok: true, messages: [`gate ${g.id} answered ${token}; a RULE_REVIEW follows`] };
}

// ---- RULE_REVIEW -----------------------------------------------------------------------------

export const REVIEW_RESULTS = ["rule", "no_rule"] as const;
const REVIEW_CAPS: Record<string, number> = {
  condition: 300,
  scope: 300,
  exceptions: 300,
  outcome: 300,
  reason: 500,
};

export interface ReviewFile {
  condition: string;
  scope: string;
  exceptions: string;
  outcome: string;
  reason: string;
}

export type ReviewParse = { ok: true; value: Partial<ReviewFile> } | { ok: false; error: string };

/**
 * The RULE_REVIEW file: `rule` needs {condition, scope, exceptions, outcome, reason}; `no_rule`
 * takes at most {reason}. Capped, one line each (reason may span lines), no local path or secret.
 */
export function parseReviewFile(text: string, result: "rule" | "no_rule"): ReviewParse {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return { ok: false, error: "the RULE_REVIEW file is not JSON" };
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) {
    return { ok: false, error: "the RULE_REVIEW file must be a JSON object" };
  }
  const r = o as Record<string, unknown>;
  const allowed = result === "rule" ? Object.keys(REVIEW_CAPS) : ["reason"];
  for (const k of Object.keys(r)) {
    if (!allowed.includes(k)) return { ok: false, error: `unknown field ${k} for ${result}` };
  }
  const value: Partial<ReviewFile> = {};
  for (const k of allowed) {
    const v = r[k];
    if (v === undefined && result === "no_rule") continue;
    if (typeof v !== "string" || v.trim() === "") {
      return { ok: false, error: `${k} must be a non-empty string` };
    }
    const s = v.trim();
    if (s.length > REVIEW_CAPS[k]) {
      return { ok: false, error: `${k} is longer than ${REVIEW_CAPS[k]}` };
    }
    if (k !== "reason" && /[\r\n]/.test(s)) return { ok: false, error: `${k} must be one line` };
    const bad = forbiddenReason(s);
    if (bad) return { ok: false, error: `${k} ${bad}` };
    value[k as keyof ReviewFile] = s;
  }
  return { ok: true, value };
}

/** The ONE comment a review posts on the gate: deterministic (action id, no timestamp). */
export function reviewComment(
  actionId: string,
  gate: string,
  result: "rule" | "no_rule",
  v: Partial<ReviewFile>,
  /** What `gate` names: a gate task, or (a judgment's review) the judged scene. */
  what: "gate" | "scene" = "gate",
): string {
  const lines = [`baton RULE_REVIEW ${actionId} (${what} ${gate}): ${result}`];
  for (const k of ["condition", "scope", "exceptions", "outcome", "reason"] as const) {
    if (v[k] !== undefined) lines.push(`${k}: ${v[k]}`);
  }
  return lines.join("\n");
}

const REVIEW_FIELDS = ["condition", "scope", "exceptions", "outcome", "reason"] as const;

/**
 * sha256 hex of the canonical payload of a review: its fields in a fixed order. `ruleFields` hashes
 * only the four fields a stored rule keeps (the reason is not stored with the rule).
 */
async function reviewPayloadHash(
  _result: string,
  v: Partial<ReviewFile>,
  ruleFields = false,
): Promise<string> {
  const keys = ruleFields ? REVIEW_FIELDS.filter((k) => k !== "reason") : REVIEW_FIELDS;
  const canon = JSON.stringify(keys.filter((k) => v[k] !== undefined).map((k) => [k, v[k]]));
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canon));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface Commitment {
  result: string;
  /** Absent only for a record of the older shape (`rule_review <gate> <result>`). */
  hash?: string;
  /** Set when there is no intent record but the rule store holds this action's rule. */
  legacy?: Rule;
}

/** The intent exec of an action: `rule_review <action id> <result> <payload hash>`. */
function findIntent(events: readonly LogEvent[], id: string): Commitment | undefined {
  for (const e of events) {
    if (e.type !== "exec" || e.id !== id || !e.command.startsWith("rule_review ")) continue;
    const t = e.command.split(" ");
    if (t.length === 4 && t[1] === id) return { result: t[2], hash: t[3] };
    if (t.length === 3) return { result: t[2] };
  }
  return undefined;
}

export interface ReviewDoneDeps {
  log: ActionLog;
  gates: GatePort;
  rules: Pick<RuleStore, "lookup" | "addRule" | "list">;
  readFile(path: string): Promise<string>;
  /** The one gate lock (see `GateLock`); absent in a single-process caller. */
  lock?: GateLock;
}

/**
 * `done <RULE_REVIEW> --result rule|no_rule [--file F]`, under the gate lock: the review is still
 * pending (else the action is superseded), the file is valid, and for `rule` the gate has a usable
 * key and the rule store is readable. ALL of that is checked BEFORE anything is posted, so a
 * refused result writes nothing and the advised retry posts the one comment. Then the review is
 * posted once on the gate task and, for `rule`, the rule store is written through `addRule` with
 * this action's id (the only writer; a retry writes nothing twice). The caller closes the action
 * last.
 */
export function handleRuleReviewDone(
  deps: ReviewDoneDeps,
  a: ActionRecord,
  result: string,
  file: string | undefined,
): Promise<FlowOutcome> {
  return underGateLock(deps.lock, () => reviewDone(deps, a, result, file));
}

async function reviewDone(
  deps: ReviewDoneDeps,
  a: ActionRecord,
  result: string,
  file: string | undefined,
): Promise<FlowOutcome> {
  if (result !== "rule" && result !== "no_rule") return fail(`not a RULE_REVIEW result: ${result}`);
  // The decision under review: a gate (`gate:<id>`, its task) or an LLM judgment (`judge:<WORK id>`,
  // its scene). One flow for both; only what the subject is differs (resolveSubject).
  const ref = a.detail ?? (a.task ? `gate:${a.task}` : undefined);
  if (!ref) return fail("this RULE_REVIEW names no decision; the action stays open");
  const events = await deps.log.events();
  if (!pendingReview(events).some((p) => p.ref === ref)) {
    return fail(`the review of ${ref.replace(":", " ")} is no longer pending`, true);
  }
  if (result === "rule" && file === undefined) {
    return fail("a `rule` review needs --file {condition, scope, exceptions, outcome, reason}");
  }
  const parsed = file === undefined
    ? { ok: true as const, value: {} as Partial<ReviewFile> }
    : parseReviewFile(await deps.readFile(file), result);
  if (!parsed.ok) return fail(parsed.error);
  const subj = await resolveSubject(deps, a, ref, events);
  if (!subj.ok) return subj.out;
  const view = subj.subject;
  const gate = view.label;
  let existing: Awaited<ReturnType<ReviewDoneDeps["rules"]["lookup"]>>;
  if (result === "rule") {
    if (!view.hasKey) {
      return fail(`${view.what} ${gate} has no usable key; report no_rule`);
    }
    // A rule is written only for the scene the user answered (or the LLM judged): a template
    // edited after the gate was made (hash/key mismatch) names another scene, so it is refused
    // before anything is posted. An otherwise intact gate closed outside baton is fine.
    if (view.notIntact !== undefined) {
      return fail(
        `${view.what} ${gate} no longer matches the scene it was made for (${view.notIntact}); ` +
          `no rule is written, report no_rule`,
      );
    }
    // A scene's decisions are one of its closed answers: a rule may say nothing else.
    const outcome = (parsed.value as Partial<ReviewFile>).outcome;
    if (view.answers && outcome !== undefined && !view.answers.includes(outcome)) {
      return fail(
        `outcome must be one of the scene's answers (${view.answers.join(", ")}), not ` +
          `"${outcome}"; nothing was written or posted`,
      );
    }
    try {
      existing = await deps.rules.lookup(view.key);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      return fail(`the rule store cannot be read (${m}); nothing was posted, retry later`);
    }
  }
  // The commitment of this action: what an earlier attempt already decided (its intent record, or
  // a rule it wrote before the intent was recorded). A retry may only complete it, never change it.
  const hash = await reviewPayloadHash(result, parsed.value);
  const intent = findIntent(events, a.id);
  let committed = intent;
  if (!committed) {
    let mine: Rule | undefined;
    try {
      mine = (await deps.rules.list()).find((r) => r.created_by === a.id);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      return fail(`the rule store cannot be read (${m}); nothing was posted, retry later`);
    }
    if (mine) {
      committed = {
        result: "rule",
        hash: await reviewPayloadHash("rule", {
          condition: mine.condition,
          scope: mine.scope,
          exceptions: mine.exceptions,
          outcome: mine.outcome,
        }, true),
        legacy: mine,
      };
    }
  }
  if (committed) {
    const same = committed.result === result &&
      (committed.hash === undefined ? true : committed.legacy
        ? result === "rule" &&
          (await reviewPayloadHash("rule", parsed.value, true)) === committed.hash
        : committed.hash === hash);
    if (!same) {
      return fail(
        `RULE_REVIEW ${a.id} is already committed as ${committed.result}` +
          `${committed.hash ? ` with payload hash ${committed.hash}` : ""}; this retry ` +
          `(${result}, payload hash ${hash}) differs. Nothing was written or posted: repeat the ` +
          `committed result with the same file`,
      );
    }
  }
  if (!intent) {
    // The intent comes FIRST, before the comment and the rule: a crash after any later write
    // leaves a record that fixes what the retry may do.
    await deps.log.exec({
      id: a.id,
      session: a.session,
      command: `rule_review ${a.id} ${result} ${hash}`,
      ok: true,
      detail: gate,
    });
  }
  const posted = await view.post(reviewComment(a.id, gate, result, parsed.value, view.what));
  if (!posted.ok) return fail(posted.reason);
  let ruleId: string | undefined;
  if (result === "rule") {
    const v = parsed.value as ReviewFile;
    const rule = await deps.rules.addRule({
      key: view.key,
      key_text: view.key_text,
      kind: view.kind,
      condition: v.condition,
      scope: v.scope,
      exceptions: v.exceptions,
      outcome: v.outcome,
      source: view.source,
      ...(existing && existing.id !== `rule:${a.id}` ? { supersedes: existing.id } : {}),
    }, a.id);
    ruleId = rule.id;
  }
  const where = view.what === "gate" ? `posted on ${gate}` : `recorded for scene ${gate}`;
  return {
    ok: true,
    messages: [
      result === "rule" ? `review ${where}; rule ${ruleId} written` : `review ${where}; no rule`,
    ],
  };
}

/** What a RULE_REVIEW is about, as the one review flow needs it. */
interface ReviewSubject {
  /** `gate` (a gate task) or `scene` (an LLM judgment's scene). */
  what: "gate" | "scene";
  /** The gate id, or the scene id. */
  label: string;
  hasKey: boolean;
  key: string;
  key_text: string;
  kind: string;
  /** Why the subject no longer matches the scene it was made for; undefined = intact. */
  notIntact?: string;
  /** The closed answer set a rule's outcome must come from (a scene's gate or judgment). */
  answers?: string[];
  source: "gate" | "llm_judgment";
  /** Post the review text where the decision lives (the gate task; for a judgment, L1). */
  post(text: string): Promise<{ ok: true } | { ok: false; reason: string }>;
}

/**
 * Resolve the subject of a review from its ref. A gate: the gate task (its template is the scene).
 * A judgment: the scene event itself, whose key must equal the key recorded on the `WORK judge`
 * when it was issued (an intact scene); the review has no task to post on, so its text goes to L1.
 */
async function resolveSubject(
  deps: ReviewDoneDeps,
  a: ActionRecord,
  ref: string,
  events: readonly LogEvent[],
): Promise<{ ok: true; subject: ReviewSubject } | { ok: false; out: FlowOutcome }> {
  const m = /^(gate|judge):(.+)$/.exec(ref);
  if (!m) return { ok: false, out: fail(`this RULE_REVIEW names no known decision (${ref})`) };
  if (m[1] === "gate") {
    const gate = m[2];
    const view = await deps.gates.get(gate);
    if (!view) return { ok: false, out: fail(`gate ${gate} not found`) };
    const ask = /^ASK:(.+)$/.exec(view.createdBy);
    const facts = ask
      ? ((await deps.log.actions()).get(ask[1])?.input as { ask?: AskFacts } | null)?.ask
      : undefined;
    return {
      ok: true,
      subject: {
        what: "gate",
        label: gate,
        hasKey: !!view.template && view.key !== "",
        key: view.key,
        key_text: view.template?.key_text ?? "",
        kind: view.kind,
        notIntact: view.intact ? undefined : view.problems.join("; "),
        answers: facts?.scene?.answers,
        source: "gate",
        post: async (text) => {
          const r = await deps.gates.postReview(gate, text);
          return r.ok ? { ok: true } : { ok: false, reason: r.reason };
        },
      },
    };
  }
  const work = (await deps.log.actions()).get(m[2]);
  if (!work || work.kind !== "WORK" || work.detail !== "judge" || !work.done_at) {
    return { ok: false, out: fail(`${m[2]} is not a reported LLM judgment`) };
  }
  const scene = foldScenes(events).states.find((s) => s.scene.id === work.task)?.scene;
  if (!scene) return { ok: false, out: fail(`scene ${work.task} of the judgment is not recorded`) };
  const rk = await ruleKey(scene.kind, scene.scene);
  const recorded = (work.refs ?? []).find((r) => r.startsWith("key:"))?.slice(4);
  return {
    ok: true,
    subject: {
      what: "scene",
      label: scene.id,
      hasKey: true,
      key: rk.key,
      key_text: rk.key_text,
      kind: scene.kind,
      notIntact: recorded === rk.key
        ? undefined
        : "its key differs from the one the judge was issued for",
      answers: scene.answers,
      source: "llm_judgment",
      post: async (text) => {
        // Once per review action (a retry writes nothing twice). The text is the review comment.
        if (!hasExec(await deps.log.events(), a.id, "review_note ")) {
          await deps.log.exec({
            id: a.id,
            session: a.session,
            command: `review_note ${a.id}`,
            ok: true,
            detail: text,
          });
        }
        return { ok: true };
      },
    },
  };
}
