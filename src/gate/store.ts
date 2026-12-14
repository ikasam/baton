// How a gate lives in beads (spec §3.1 gate template, §3.3 ASK, design6 "Gate"): a task labeled
// `gate`, held by the user with `needs-reply` while open (the task model's I2/I3), closed by the
// user's answer (I7: needs-reply is removed in the same write).
//
//   metadata gate_template, gate_template_sha256   the validated template and its hash
//   metadata gate_key, gate_kind                   precedent key (sha256 of the key text), kind name
//   metadata gate_approval, gate_options           approval gate flag, answer tokens (JSON array)
//   metadata gate_created_by                       `ASK:<action id>`: the only creator
//   metadata gate_state                            open | answered
//   metadata gate_answer, gate_answered_by, gate_answered_at   written once, by `answer`
//
// Same discipline as RequestStore: no generic create (`open()` is the only creator, idempotent per
// ASK action id), a gate this store did not create (a raw `bd create -l gate`) reads invalid and
// is never written, every write re-reads its premise first and verifies after (fail closed), and
// the child `bd` gets the clean environment of bdEnv.
//
// Limit (as RequestStore): `bd update` guards on status and assignee, not on metadata. Two writers
// racing on one gate could both pass the check; gate writes come from the one orchestrator path.
//
// Partial failures are completed by a retry that writes only what is missing: `open` after a lost
// create reply finds the gate by its ASK action id; `answer` retried with the same token and actor
// on a gate that is already closed by that answer posts only the missing comment; `postAccepted`
// finds its comment by text and never posts twice.

import { safeTitle } from "../request/fields.ts";
import { violatedInvariants } from "../core/task.ts";
import { type BdRunner, defaultRunner } from "../store/beads.ts";
import {
  type BeadsIssue,
  DEFAULT_ORCHESTRATOR,
  DEFAULT_USER,
  type Identity,
  LABEL_NEEDS_REPLY,
  parseListIds,
  parseShow,
  toTaskState,
} from "../store/beads_parse.ts";
import { InvariantError } from "../store/port.ts";
import { ruleKey } from "../rules/key.ts";
import { type GateTemplate, renderGate, templateSha256, validateGateTemplate } from "./template.ts";

export const LABEL_GATE = "gate";
export const META_TEMPLATE = "gate_template";
export const META_TEMPLATE_HASH = "gate_template_sha256";
export const META_KEY = "gate_key";
export const META_KIND = "gate_kind";
export const META_APPROVAL = "gate_approval";
export const META_OPTIONS = "gate_options";
export const META_CREATED_BY = "gate_created_by";
export const META_STATE = "gate_state";
export const META_ANSWER = "gate_answer";
export const META_ANSWERED_BY = "gate_answered_by";
export const META_ANSWERED_AT = "gate_answered_at";

export type GateState = "open" | "answered";

export interface GateView {
  id: string;
  title: string;
  /** False when the task is not a gate this store may write (see `problems`). */
  valid: boolean;
  problems: string[];
  /**
   * The stored template, its hash, key, kind, approval flag and options agree and the gate was made
   * by an ASK: the scene the user answered is the scene the key names. Independent of the gate's
   * state, so an otherwise intact gate closed outside baton is still intact.
   */
  intact: boolean;
  /** Present when the stored template parsed. */
  template?: GateTemplate;
  /** sha256 precedent key. */
  key: string;
  kind: string;
  approval: boolean;
  options: string[];
  state: GateState;
  /** The ASK action that created it (`ASK:<action id>`). */
  createdBy: string;
  answer?: string;
  answeredBy?: string;
  /** The beads status (`open` until answered, then `closed`). */
  beadsStatus: string;
}

export type GateOutcome =
  | { ok: true; view: GateView; created?: boolean }
  | { ok: false; reason: string };

export interface OpenInput {
  /** The id of the ASK action: makes the creation idempotent across a crash before `done`. */
  action: string;
  template: GateTemplate;
}

export interface GateStoreOptions {
  /** Explicit absolute `.beads` directory; never inferred, BEADS_DIR is never read. */
  beadsDir: string;
  /** The acting session (BEADS_ACTOR of the child). */
  session: string;
  /** The human the gates are assigned to (a real beads actor). Default `user` (tests only). */
  userName?: string;
  /**
   * Refuse to CREATE a gate when no `userName` is given: the `user` placeholder is nobody's
   * actor, so a gate assigned to it is never seen by the human (bt-rcq.44). Reads and answers are
   * not affected.
   */
  requireUserName?: boolean;
  orchestratorName?: string;
  runner?: BdRunner;
  clock?: () => Date;
}

const EXIT_STALE_GUARD = 13;

/** The comment `postAccepted` posts for an approval gate. */
export function acceptedComment(options: readonly string[]): string {
  return `baton: this gate is answered only with one of these tokens: ${options.join(", ")}`;
}

/** The comment `answer` posts when it closes a gate. */
export function answerComment(token: string, actor: string): string {
  return `baton: gate answered ${token} by ${actor}`;
}

export class GateStore {
  readonly #dir: string;
  readonly #session: string;
  readonly #id: Identity;
  readonly #noHuman: boolean;
  readonly #run: BdRunner;
  readonly #clock: () => Date;

  constructor(opts: GateStoreOptions) {
    if (!opts.beadsDir || !opts.beadsDir.startsWith("/")) {
      throw new Error(
        "GateStore needs an explicit absolute beadsDir; it never falls back to BEADS_DIR",
      );
    }
    if (!opts.session) throw new Error("GateStore needs the acting session name");
    this.#dir = opts.beadsDir;
    this.#session = opts.session;
    this.#id = {
      session: opts.session,
      user: opts.userName ?? DEFAULT_USER,
      orchestrator: opts.orchestratorName ?? DEFAULT_ORCHESTRATOR,
    };
    this.#noHuman = !!opts.requireUserName && !opts.userName;
    this.#run = opts.runner ?? defaultRunner;
    this.#clock = opts.clock ?? (() => new Date());
  }

  async #bdOk(args: string[]): Promise<string> {
    const r = await this.#run(args, this.#dir, this.#session);
    if (r.code !== 0) {
      throw new Error(
        `bd ${args[0]} failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`,
      );
    }
    return r.stdout;
  }

  async #issue(id: string): Promise<BeadsIssue | null> {
    const r = await this.#run(["show", id], this.#dir, this.#session);
    if (r.code !== 0) {
      if (/not found|no issues found/i.test(r.stderr + r.stdout)) return null;
      throw new Error(`bd show failed (exit ${r.code}): ${r.stderr.trim()}`);
    }
    return parseShow(r.stdout).find((i) => i.id === id) ?? null;
  }

  async #comments(id: string): Promise<string[]> {
    const data: unknown = JSON.parse(await this.#bdOk(["comments", id]));
    if (!Array.isArray(data)) throw new Error("unexpected bd output: comments is not an array");
    return data.map((
      c,
    ) => (typeof (c as { text?: unknown })?.text === "string" ? (c as { text: string }).text : ""));
  }

  /** Post `text` unless a comment with exactly this text is already there. True when posted. */
  async #commentOnce(id: string, text: string): Promise<boolean> {
    if ((await this.#comments(id)).includes(text)) return false;
    await this.#bdOk(["comments", "add", id, text]);
    return true;
  }

  /**
   * ASK: create the gate with its template. The only creator. Idempotent per ASK action id: a
   * retry after a crash (even one that lost the create reply) returns the gate the first attempt
   * made and never creates a second.
   */
  async open(input: OpenInput): Promise<GateOutcome> {
    if (typeof input.action !== "string" || input.action.trim() === "") {
      return { ok: false, reason: "a gate needs the id of its ASK action" };
    }
    const checked = await validateGateTemplate(input.template);
    if (!checked.ok) {
      return { ok: false, reason: `bad gate template: ${checked.errors.join("; ")}` };
    }
    const t = checked.template;
    const createdBy = `ASK:${input.action}`;

    const same = (await this.list()).filter((g) => g.createdBy === createdBy);
    if (same.length > 0) {
      const good = same.find((g) => g.valid);
      if (good && same.length === 1) return { ok: true, view: good, created: false };
      return {
        ok: false,
        reason:
          `ASK ${input.action} already has ${same.length} gate task(s) and they are not one valid gate; nothing created`,
      };
    }
    if (this.#noHuman) {
      return {
        ok: false,
        reason: "no human actor is known to hold the gate (give --user-actor, set `userActors` " +
          "in dispatch-policy.json, or set BD_HUMAN or USER); nothing created",
      };
    }

    const key = (await ruleKey(t.kind, JSON.parse(t.key_text).scene)).key;
    const metadata = {
      [META_TEMPLATE]: JSON.stringify(t),
      [META_TEMPLATE_HASH]: await templateSha256(t),
      [META_KEY]: key,
      [META_KIND]: t.kind,
      [META_APPROVAL]: String(t.approval),
      [META_OPTIONS]: JSON.stringify(t.options),
      [META_CREATED_BY]: createdBy,
      [META_STATE]: "open",
    };
    const out = JSON.parse(
      await this.#bdOk([
        "create",
        "-t",
        "task",
        "-l",
        `${LABEL_GATE},${LABEL_NEEDS_REPLY}`,
        "-a",
        this.#id.user,
        "-d",
        renderGate(t),
        "--metadata",
        JSON.stringify(metadata),
        `--title=${safeTitle(`Gate: ${t.decide}`.slice(0, 150))}`,
      ]),
    );
    const id = (Array.isArray(out) ? out[0] : out)?.id;
    if (typeof id !== "string") throw new Error("unexpected bd create output: no id");
    const view = await this.get(id);
    if (!view || !view.valid) {
      throw new InvariantError(id, [], `created gate reads back invalid: ${view?.problems}`);
    }
    return { ok: true, view, created: true };
  }

  async get(id: string): Promise<GateView | null> {
    const issue = await this.#issue(id);
    return issue ? await this.#toView(issue) : null;
  }

  /** Every task labeled `gate`, valid or not, closed ones included. */
  async list(): Promise<GateView[]> {
    const ids = parseListIds(
      await this.#bdOk(["list", "--label", LABEL_GATE, "--all", "--limit", "0"]),
    );
    if (ids.length === 0) return [];
    const issues = parseShow(await this.#bdOk(["show", ...ids]));
    const views: GateView[] = [];
    for (const i of issues) if (i.labels.includes(LABEL_GATE)) views.push(await this.#toView(i));
    return views;
  }

  /** The valid gates that still wait for an answer. */
  async listOpen(): Promise<GateView[]> {
    return (await this.list()).filter((g) => g.valid && g.state === "open");
  }

  /**
   * Record the user's answer: re-reads, requires a valid gate that is still open and a token of
   * its options, then closes it (needs-reply removed) with the token in `gate_answer` and a
   * comment. A closed, foreign or invalid gate and a wrong token write nothing. A retry with the
   * same token and actor on a gate this answer already closed only posts the missing comment.
   */
  async answer(id: string, token: string, actor: string): Promise<GateOutcome> {
    if (typeof actor !== "string" || actor.trim() === "") {
      return { ok: false, reason: "an answer needs the actor who gave it" };
    }
    const issue = await this.#issue(id);
    if (!issue) return { ok: false, reason: `gate ${id} not found` };
    const cur = await this.#toView(issue);
    if (!cur.valid) {
      return { ok: false, reason: `${id} is not a valid gate (${cur.problems.join("; ")})` };
    }
    if (cur.state === "answered") {
      if (cur.answer === token && cur.answeredBy === actor) {
        await this.#commentOnce(id, answerComment(token, actor));
        return { ok: true, view: cur, created: false };
      }
      return { ok: false, reason: `gate ${id} is already answered; nothing written` };
    }
    if (!cur.options.includes(token)) {
      return {
        ok: false,
        reason: `"${token}" is not an answer of gate ${id} (one of: ${cur.options.join(", ")})`,
      };
    }
    const w = await this.#run(
      [
        "update",
        id,
        "--if-status",
        "open",
        "--if-assignee",
        issue.assignee,
        "-s",
        "closed",
        "--remove-label",
        LABEL_NEEDS_REPLY,
        "--set-metadata",
        `${META_STATE}=answered`,
        "--set-metadata",
        `${META_ANSWER}=${token}`,
        "--set-metadata",
        `${META_ANSWERED_BY}=${actor}`,
        "--set-metadata",
        `${META_ANSWERED_AT}=${this.#clock().toISOString()}`,
      ],
      this.#dir,
      this.#session,
    );
    if (w.code === EXIT_STALE_GUARD) {
      return { ok: false, reason: `gate ${id} changed concurrently; nothing was written` };
    }
    if (w.code !== 0) throw new Error(`bd update failed (exit ${w.code}): ${w.stderr.trim()}`);
    await this.#commentOnce(id, answerComment(token, actor));

    const after = await this.get(id);
    if (!after) throw new InvariantError(id, [], "gate vanished after write");
    if (!after.valid || after.state !== "answered" || after.answer !== token) {
      throw new InvariantError(
        id,
        [],
        after.valid ? "gate does not read as answered after the write" : after.problems.join("; "),
      );
    }
    return { ok: true, view: after, created: false };
  }

  /**
   * Approval gate, free text from the user: the gate stays open and baton posts the accepted
   * tokens as ONE comment on it. Idempotent: the comment is found by its text, never posted twice.
   */
  async postAccepted(id: string): Promise<GateOutcome & { posted?: boolean }> {
    const cur = await this.get(id);
    if (!cur) return { ok: false, reason: `gate ${id} not found` };
    if (!cur.valid) {
      return { ok: false, reason: `${id} is not a valid gate (${cur.problems.join("; ")})` };
    }
    if (cur.state !== "open") return { ok: false, reason: `gate ${id} is already answered` };
    if (!cur.approval) {
      return {
        ok: false,
        reason: `gate ${id} is not an approval gate: its answer goes through RECEIVE answer:<gate>`,
      };
    }
    const posted = await this.#commentOnce(id, acceptedComment(cur.options));
    const after = await this.get(id);
    if (!after || !after.valid || after.state !== "open") {
      throw new InvariantError(id, [], "gate changed beyond the comment");
    }
    return { ok: true, view: after, posted };
  }

  /**
   * RULE_REVIEW: post `text` (the review of the gate's decision, R5) as ONE comment on the gate
   * task, found by its exact text so a retry never posts twice. Allowed on a gate baton created
   * (label `gate`, `gate_created_by` ASK) even when it reads invalid only because it was closed
   * outside baton: the review of an externally closed gate must still be recordable. Nothing else
   * about the gate is written.
   */
  async postReview(id: string, text: string): Promise<GateOutcome & { posted?: boolean }> {
    if (typeof text !== "string" || text.trim() === "") {
      return { ok: false, reason: "a review comment needs text" };
    }
    const issue = await this.#issue(id);
    if (!issue) return { ok: false, reason: `gate ${id} not found` };
    if (
      !issue.labels.includes(LABEL_GATE) || !/^ASK:.+/.test(String(issue.metadata[META_CREATED_BY]))
    ) {
      return { ok: false, reason: `${id} is not a gate baton created; nothing written` };
    }
    const posted = await this.#commentOnce(id, text);
    return { ok: true, view: await this.#toView(issue), posted };
  }

  /** Beads issue -> gate view; never throws on a malformed task, it reports `problems`. */
  async #toView(issue: BeadsIssue): Promise<GateView> {
    return await toGateView(issue, this.#id);
  }
}

/** Beads issue -> gate view; never throws on a malformed task, it reports `problems`. */
export async function toGateView(issue: BeadsIssue, id: Identity): Promise<GateView> {
  const m = issue.metadata;
  const problems: string[] = [];
  const s = (k: string): string => (typeof m[k] === "string" ? m[k] as string : "");
  if (!issue.labels.includes(LABEL_GATE)) problems.push("no `gate` label");
  const createdBy = s(META_CREATED_BY);
  if (!/^ASK:.+/.test(createdBy)) problems.push("not created by ASK");

  // The scene the user answered is intact when the stored template, its hash, key, kind, approval
  // flag and options all agree (the problems recorded between these two marks) and the gate was
  // made by an ASK. A rule is only ever written for an intact scene.
  const problemsBefore = problems.length;
  let template: GateTemplate | undefined;
  try {
    const checked = await validateGateTemplate(JSON.parse(s(META_TEMPLATE)));
    if (checked.ok) template = checked.template;
    else problems.push(`stored template invalid: ${checked.errors.join("; ")}`);
  } catch {
    problems.push(`${META_TEMPLATE} missing or not JSON`);
  }
  let key = "";
  if (template) {
    if (s(META_TEMPLATE_HASH) !== await templateSha256(template)) {
      problems.push("template does not match its hash (edited outside baton)");
    }
    try {
      key = (await ruleKey(template.kind, JSON.parse(template.key_text).scene)).key;
    } catch {
      problems.push("template key text unusable");
    }
    if (s(META_KEY) !== key) problems.push(`${META_KEY} does not match the template`);
    if (s(META_KIND) !== template.kind) problems.push(`${META_KIND} does not match the template`);
    if (s(META_APPROVAL) !== String(template.approval)) {
      problems.push(`${META_APPROVAL} does not match the template`);
    }
    if (s(META_OPTIONS) !== JSON.stringify(template.options)) {
      problems.push(`${META_OPTIONS} does not match the template`);
    }
  }
  const intact = template !== undefined && problems.length === problemsBefore &&
    problemsBefore === 0;
  const state = s(META_STATE);
  if (state !== "open" && state !== "answered") problems.push(`${META_STATE} is not open|answered`);
  const answer = s(META_ANSWER);
  if (state === "open") {
    if (issue.status !== "open") problems.push("gate_state open but the task is not open");
    if (answer !== "") problems.push("an open gate has an answer");
  } else if (state === "answered") {
    if (issue.status !== "closed") problems.push("gate_state answered but the task is not closed");
    if (template && !template.options.includes(answer)) {
      problems.push("the recorded answer is not one of the options");
    }
  }
  // the task model's invariants hold for the gate as a task held by the user (I2, I3, I7, ...)
  try {
    // a gate made before bt-rcq.44 is held by the placeholder `user`: still the user's gate
    const held = issue.assignee === DEFAULT_USER ? { ...id, user: DEFAULT_USER } : id;
    const ts = toTaskState(issue, held);
    if (ts.assignee !== "User") problems.push("a gate is held by the user");
    if (state === "open" && !ts.needs_reply) problems.push("an open gate needs needs-reply");
    const inv = violatedInvariants(ts);
    if (inv.length) problems.push(`violates ${inv.join(",")}`);
  } catch (e) {
    problems.push(`task state unreadable: ${(e as Error).message}`);
  }
  return {
    id: issue.id,
    title: issue.title,
    valid: problems.length === 0,
    problems,
    intact,
    template,
    key,
    kind: template?.kind ?? s(META_KIND),
    approval: template?.approval ?? false,
    options: template?.options ?? [],
    state: state === "answered" ? "answered" : "open",
    createdBy,
    answer: answer || undefined,
    answeredBy: s(META_ANSWERED_BY) || undefined,
    beadsStatus: issue.status,
  };
}
