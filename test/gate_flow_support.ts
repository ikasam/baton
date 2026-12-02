// Fakes for the gate-flow tests: an in-memory gate store that behaves like src/gate/store.ts
// (idempotent open per ASK id, one answer, comment-once, an outside close reads invalid) and can
// simulate a task-store outage. The real store is covered against bd in gate_store_test.ts.

import { AuditStore } from "../src/audit/audit.ts";
import type { GateView } from "../src/gate/store.ts";
import { type GateTemplate, validateGateTemplate } from "../src/gate/template.ts";
import { ruleKey } from "../src/rules/key.ts";
import type { GatePort } from "../src/request/gate_flow.ts";

interface Rec {
  id: string;
  template: GateTemplate;
  key: string;
  createdBy: string;
  state: "open" | "answered";
  answer?: string;
  answeredBy?: string;
  status: "open" | "closed";
  /** Closed with `bd close`: gate_state still says open. */
  external: boolean;
  /** The stored template was edited after the gate was made (hash/key mismatch). */
  tampered?: boolean;
  comments: string[];
}

export class FakeGates implements GatePort {
  recs = new Map<string, Rec>();
  /** The task store is down: every read and write throws. */
  down = false;
  reads = 0;
  creates = 0;
  /** Throw after creating (the reply is lost), once. */
  loseCreateReply = false;
  #n = 0;

  #guard() {
    if (this.down) throw new Error("bd: task store unavailable");
    this.reads++;
  }

  #view(r: Rec): GateView {
    const problems: string[] = [];
    if (r.external) problems.push("gate_state open but the task is not open");
    if (r.tampered) problems.push("template does not match its hash (edited outside baton)");
    return {
      id: r.id,
      title: `Gate: ${r.template.decide}`,
      valid: problems.length === 0,
      problems,
      intact: !r.tampered,
      template: r.template,
      key: r.key,
      kind: r.template.kind,
      approval: r.template.approval,
      options: r.template.options,
      state: r.state,
      createdBy: r.createdBy,
      answer: r.answer,
      answeredBy: r.answeredBy,
      beadsStatus: r.status,
    };
  }

  async open(
    input: { action: string; template: GateTemplate },
  ): Promise<{ ok: true; view: GateView; created?: boolean } | { ok: false; reason: string }> {
    this.#guard();
    const checked = await validateGateTemplate(input.template);
    if (!checked.ok) {
      return { ok: false, reason: `bad gate template: ${checked.errors.join("; ")}` };
    }
    const createdBy = `ASK:${input.action}`;
    const same = [...this.recs.values()].filter((r) => r.createdBy === createdBy);
    if (same.length === 1) return { ok: true, view: this.#view(same[0]), created: false };
    const t = checked.template;
    const rec: Rec = {
      id: `g-${++this.#n}`,
      template: t,
      key: (await ruleKey(t.kind, JSON.parse(t.key_text).scene)).key,
      createdBy,
      state: "open",
      status: "open",
      external: false,
      comments: [],
    };
    this.recs.set(rec.id, rec);
    this.creates++;
    if (this.loseCreateReply) {
      this.loseCreateReply = false;
      throw new Error("bd create: reply lost");
    }
    return { ok: true, view: this.#view(rec), created: true };
  }

  get(id: string): Promise<GateView | null> {
    this.#guard();
    const r = this.recs.get(id);
    return Promise.resolve(r ? this.#view(r) : null);
  }

  list(): Promise<GateView[]> {
    this.#guard();
    return Promise.resolve([...this.recs.values()].map((r) => this.#view(r)));
  }

  #once(r: Rec, text: string): boolean {
    if (r.comments.includes(text)) return false;
    r.comments.push(text);
    return true;
  }

  answer(
    id: string,
    token: string,
    actor: string,
  ): Promise<{ ok: true; view: GateView; created?: boolean } | { ok: false; reason: string }> {
    this.#guard();
    const r = this.recs.get(id);
    if (!r) return Promise.resolve({ ok: false, reason: `gate ${id} not found` });
    if (r.external) return Promise.resolve({ ok: false, reason: `${id} is not a valid gate` });
    if (r.state === "answered") {
      if (r.answer === token && r.answeredBy === actor) {
        this.#once(r, `baton: gate answered ${token} by ${actor}`);
        return Promise.resolve({ ok: true, view: this.#view(r) });
      }
      return Promise.resolve({
        ok: false,
        reason: `gate ${id} is already answered; nothing written`,
      });
    }
    if (!r.template.options.includes(token)) {
      return Promise.resolve({ ok: false, reason: `"${token}" is not an answer of gate ${id}` });
    }
    r.state = "answered";
    r.status = "closed";
    r.answer = token;
    r.answeredBy = actor;
    this.#once(r, `baton: gate answered ${token} by ${actor}`);
    return Promise.resolve({ ok: true, view: this.#view(r) });
  }

  postAccepted(
    id: string,
  ): Promise<
    { ok: true; view: GateView; created?: boolean; posted?: boolean } | {
      ok: false;
      reason: string;
    }
  > {
    this.#guard();
    const r = this.recs.get(id);
    if (!r) return Promise.resolve({ ok: false, reason: `gate ${id} not found` });
    if (r.state !== "open" || !r.template.approval) {
      return Promise.resolve({ ok: false, reason: `gate ${id} takes no accepted-token comment` });
    }
    const posted = this.#once(
      r,
      `baton: this gate is answered only with one of these tokens: ${
        r.template.options.join(", ")
      }`,
    );
    return Promise.resolve({ ok: true, view: this.#view(r), posted });
  }

  postReview(
    id: string,
    text: string,
  ): Promise<
    { ok: true; view: GateView; created?: boolean; posted?: boolean } | {
      ok: false;
      reason: string;
    }
  > {
    this.#guard();
    const r = this.recs.get(id);
    if (!r) return Promise.resolve({ ok: false, reason: `gate ${id} not found` });
    const posted = this.#once(r, text);
    return Promise.resolve({ ok: true, view: this.#view(r), posted });
  }

  /** The user ran `bd close <gate>`: closed, but gate_state still says open. */
  externalClose(id: string) {
    const r = this.recs.get(id)!;
    r.status = "closed";
    r.external = true;
  }

  /** The comments of a gate that are reviews (not answers or accepted-token notes). */
  reviews(id: string): string[] {
    return this.recs.get(id)!.comments.filter((c) => c.startsWith("baton RULE_REVIEW"));
  }
}

/** One audit `human_turn` record: the turn `key` typed in `session`, with its text hash. */
export function addTurn(
  stateDir: string,
  key: string,
  session: string,
  minute: number,
  textHash: string,
): Promise<number> {
  return new AuditStore(stateDir).append([{
    type: "human_turn",
    key,
    session,
    at: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(),
    text_hash: textHash,
    source: "user",
    request: null,
  }]);
}
