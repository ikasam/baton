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

import type { ActionLog, ActionRecord, LogEvent } from "../log/actions.ts";
import { lookupLogged } from "../rules/lookup.ts";
import { blocksNewDecision, pendingReview } from "../core/review.ts";
import type { GateStore } from "../gate/store.ts";
import { forbiddenReason, parseGateFile } from "../gate/template.ts";
import { ruleKey, type Scene } from "../rules/key.ts";
import type { RuleStore } from "../rules/store.ts";
import { OTHER_HANDLED, pendingOther } from "./other.ts";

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
  turn: string;
  at: string;
  kind: string;
  key: string;
  key_text: string;
  text_hash: string | null;
  options: string[];
  approval: boolean;
}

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
  events: LogEvent[];
  actions: Map<string, ActionRecord>;
  turns: Map<string, { at: string; text_hash?: string }>;
  /** True on the `next` path: the lookup is logged and a HIT is recorded. False: read-only. */
  write: boolean;
  newId(): string;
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
  const pending = pendingOther(deps.events).filter((p) => p.session === deps.session).sort(byAt);
  for (const p of pending) {
    const asks = [...deps.actions.values()].filter((a) => a.kind === "ASK" && a.detail === p.turn);
    const open = asks.find((a) => !a.done_at);
    const stored = (open?.input as { ask?: AskFacts } | null | undefined)?.ask;
    if (open && stored) return { found: { facts: stored, open } };
    if (asks.some((a) => a.result === "filled")) continue; // resolved; the handled exec is on its way
    const t = deps.turns.get(p.turn);
    const scene: Scene = t?.text_hash ? { text_hash: t.text_hash } : { turn: p.turn };
    try {
      const k = await ruleKey(OTHER_KIND, scene);
      const hitNow = (await deps.rules.lookup(k.key)) !== undefined;
      const askId = deps.write && !hitNow ? deps.newId() : undefined;
      let hit = hitNow;
      let ruleId: string | undefined;
      let outcomeOfRule: string | undefined;
      if (deps.write) {
        const r = await lookupLogged(deps.rules, deps.log, {
          session: deps.session,
          action: askId ?? null,
          kindName: OTHER_KIND,
          scene,
        });
        hit = r.hit;
        ruleId = r.rule?.id;
        outcomeOfRule = r.rule?.outcome;
      }
      if (hit) {
        if (deps.write) {
          await deps.log.exec({
            id: null,
            session: deps.session,
            command: `${OTHER_HANDLED} ${p.turn}`,
            ok: true,
            detail: JSON.stringify({ rule: ruleId, outcome: outcomeOfRule }),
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

const fail = (error: string, supersede = false): FlowOutcome => ({ ok: false, error, supersede });

/** Takes the ONE gate lock (`<state dir>/locks/gate.lock`); the result releases it. */
export type GateLock = () => Promise<() => Promise<void>>;

/**
 * Run `fn` holding the gate lock, so a re-check and the write after it are atomic with respect to
 * the other gate writers (two `done filled` of one ASK, two reviews). A lock that cannot be taken
 * writes nothing and says so.
 */
async function underGateLock(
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
  readFile(path: string): Promise<string>;
  /** The one gate lock (see `GateLock`); absent in a single-process caller. */
  lock?: GateLock;
}

/**
 * `done <ASK> --result filled --file F`, under the gate lock. An ASK whose OWN gate (created by
 * `ASK:<this id>`, valid or closed outside baton) exists only completes the missing records
 * (`gate open`, handled) and never creates a second gate: that is the retry of a crash after the
 * create. Otherwise the premises are re-checked now: the turn is still unresolved and no review is
 * pending (no new ladder decision starts then); the lifecycle stop does not block it. The gate is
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
  const own = hasExec(events, a.id, `${OTHER_HANDLED} `);
  if (!own && !pendingOther(events).some((p) => p.turn === turn)) {
    return fail(`turn ${turn} is already resolved; nothing to ask`, true);
  }
  if (!own && blocksNewDecision(events, a.session)) {
    return fail("a RULE_REVIEW is pending: run `baton next` and finish it first");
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
  if (!hasExec(now, a.id, `${OTHER_HANDLED} `)) {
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
  if (!hasExec(events, a.id, `gate answer ${g.id} `)) {
    await deps.log.exec({
      id: a.id,
      session: a.session,
      command: `gate answer ${g.id} ${token}`,
      ok: true,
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
): string {
  const lines = [`baton RULE_REVIEW ${actionId} (gate ${gate}): ${result}`];
  for (const k of ["condition", "scope", "exceptions", "outcome", "reason"] as const) {
    if (v[k] !== undefined) lines.push(`${k}: ${v[k]}`);
  }
  return lines.join("\n");
}

export interface ReviewDoneDeps {
  log: ActionLog;
  gates: GatePort;
  rules: Pick<RuleStore, "lookup" | "addRule">;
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
  const gate = a.task;
  if (!gate) return fail("this RULE_REVIEW names no gate; the action stays open");
  const events = await deps.log.events();
  if (!pendingReview(events).some((p) => p.ref === `gate:${gate}`)) {
    return fail(`the review of gate ${gate} is no longer pending`, true);
  }
  if (result === "rule" && file === undefined) {
    return fail("a `rule` review needs --file {condition, scope, exceptions, outcome, reason}");
  }
  const parsed = file === undefined
    ? { ok: true as const, value: {} as Partial<ReviewFile> }
    : parseReviewFile(await deps.readFile(file), result);
  if (!parsed.ok) return fail(parsed.error);
  const view = await deps.gates.get(gate);
  if (!view) return fail(`gate ${gate} not found`);
  let existing: Awaited<ReturnType<ReviewDoneDeps["rules"]["lookup"]>>;
  if (result === "rule") {
    if (!view.template || view.key === "") {
      return fail(`gate ${gate} has no usable key; report no_rule`);
    }
    try {
      existing = await deps.rules.lookup(view.key);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      return fail(`the rule store cannot be read (${m}); nothing was posted, retry later`);
    }
  }
  const posted = await deps.gates.postReview(
    gate,
    reviewComment(a.id, gate, result, parsed.value),
  );
  if (!posted.ok) return fail(posted.reason);
  let ruleId: string | undefined;
  if (result === "rule") {
    const v = parsed.value as ReviewFile;
    const rule = await deps.rules.addRule({
      key: view.key,
      key_text: view.template!.key_text,
      kind: view.kind,
      condition: v.condition,
      scope: v.scope,
      exceptions: v.exceptions,
      outcome: v.outcome,
      source: "gate",
      ...(existing && existing.id !== `rule:${a.id}` ? { supersedes: existing.id } : {}),
    }, a.id);
    ruleId = rule.id;
  }
  if (!hasExec(events, a.id, "rule_review ")) {
    await deps.log.exec({
      id: a.id,
      session: a.session,
      command: `rule_review ${gate} ${result}`,
      ok: true,
      detail: ruleId,
    });
  }
  return {
    ok: true,
    messages: [
      result === "rule"
        ? `review posted on ${gate}; rule ${ruleId} written`
        : `review posted on ${gate}; no rule`,
    ],
  };
}
