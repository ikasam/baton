// The decision rule store (spec §3.1): `<state dir>/rules.json`, replaced atomically, every
// write under the shared dir lock `rules.json.lock`. Written ONLY by a RULE_REVIEW result:
// `addRule` and `supersede` refuse without the RULE_REVIEW action id, and are idempotent per
// action id (a retry after a crash writes nothing twice). Reads need no lock. A malformed file
// is an error, never an empty store: a missing rule would silently re-open a settled decision
// (fail closed). A missing file is the legitimate empty store.

import { acquireDirLock, type LockOptions } from "../log/lock.ts";

export type RuleSource = "gate" | "user_answer" | "llm_judgment";
export type RuleStatus = "active" | "superseded";

export interface Rule {
  /** `rule:<RULE_REVIEW action id>`: one rule per review action. */
  id: string;
  /** sha256 hex precedent key (src/rules/key.ts); exact match only. */
  key: string;
  key_text: string;
  /** The decision kind name the key was built from. */
  kind: string;
  condition: string;
  scope: string;
  exceptions: string;
  outcome: string;
  source: RuleSource;
  status: RuleStatus;
  /** The RULE_REVIEW action id that wrote this rule. */
  created_by: string;
  created_at: string;
  /** The rule this one replaced. */
  supersedes?: string;
  /** The RULE_REVIEW action id that retired this rule, and when. */
  superseded_by?: string;
  superseded_at?: string;
}

export type RuleInput = Omit<
  Rule,
  "id" | "status" | "created_by" | "created_at" | "superseded_by" | "superseded_at"
>;

interface FileShape {
  version: 1;
  rules: Rule[];
}

export class RuleStoreError extends Error {}

const SOURCES = ["gate", "user_answer", "llm_judgment"];

function validate(data: unknown, path: string): FileShape {
  const bad = (why: string) => new RuleStoreError(`unrecognised rule store ${path}: ${why}`);
  const d = data as { version?: unknown; rules?: unknown } | null;
  if (!d || typeof d !== "object" || d.version !== 1 || !Array.isArray(d.rules)) {
    throw bad("not a version 1 rules file");
  }
  const activeKeys = new Set<string>();
  const ids = new Set<string>();
  for (const r of d.rules as Partial<Rule>[]) {
    if (!r || typeof r !== "object") throw bad("a rule is not an object");
    for (const f of ["id", "key", "key_text", "kind", "created_by", "created_at"] as const) {
      if (typeof r[f] !== "string" || r[f] === "") throw bad(`a rule has no ${f}`);
    }
    for (const f of ["condition", "scope", "exceptions", "outcome"] as const) {
      if (typeof r[f] !== "string") throw bad(`rule ${r.id} has no ${f}`);
    }
    if (!SOURCES.includes(r.source as string)) throw bad(`rule ${r.id} has a bad source`);
    if (r.status !== "active" && r.status !== "superseded") {
      throw bad(`rule ${r.id} has a bad status`);
    }
    if (ids.has(r.id!)) throw bad(`duplicate rule id ${r.id}`);
    ids.add(r.id!);
    if (r.status === "active") {
      if (activeKeys.has(r.key!)) throw bad(`two active rules for one key (${r.id})`);
      activeKeys.add(r.key!);
    }
  }
  return d as FileShape;
}

function needReview(actionId: string, what: string): void {
  if (typeof actionId !== "string" || actionId.trim() === "") {
    throw new RuleStoreError(`${what} refused: only a RULE_REVIEW action may write a rule`);
  }
}

export class RuleStore {
  readonly #path: string;
  readonly #lockOpts: Omit<LockOptions, "dir" | "what">;
  readonly #now: () => Date;

  constructor(
    path: string,
    opts: { lock?: Omit<LockOptions, "dir" | "what">; now?: () => Date } = {},
  ) {
    this.#path = path;
    this.#lockOpts = opts.lock ?? {};
    this.#now = opts.now ?? (() => new Date());
  }

  async #read(): Promise<FileShape> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.#path);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return { version: 1, rules: [] };
      throw e;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new RuleStoreError(`unrecognised rule store ${this.#path}: not valid JSON`);
    }
    return validate(data, this.#path);
  }

  async list(): Promise<Rule[]> {
    return (await this.#read()).rules;
  }

  /** The active rule whose key equals `key` exactly, or undefined. Throws on a malformed store. */
  async lookup(key: string): Promise<Rule | undefined> {
    return (await this.#read()).rules.find((r) => r.key === key && r.status === "active");
  }

  /**
   * Write the rule of one RULE_REVIEW action. Idempotent: a rule already written by this action
   * id is returned and nothing is written. One active rule per key: a second needs `supersedes`
   * (the active rule it replaces, retired in the same atomic write).
   */
  async addRule(input: RuleInput, reviewActionId: string): Promise<Rule> {
    needReview(reviewActionId, "addRule");
    return await this.#locked((file) => {
      const done = file.rules.find((r) => r.created_by === reviewActionId);
      if (done) return { value: done, write: false };
      const at = this.#now().toISOString();
      if (input.supersedes !== undefined) {
        const old = file.rules.find((r) => r.id === input.supersedes);
        if (!old || old.status !== "active") {
          throw new RuleStoreError(`cannot supersede ${input.supersedes}: not an active rule`);
        }
        if (old.key !== input.key) {
          throw new RuleStoreError(`cannot supersede ${old.id}: it has a different key`);
        }
        old.status = "superseded";
        old.superseded_by = reviewActionId;
        old.superseded_at = at;
      } else if (file.rules.some((r) => r.key === input.key && r.status === "active")) {
        throw new RuleStoreError("an active rule for this key exists: supersede it explicitly");
      }
      const rule: Rule = {
        ...input,
        id: `rule:${reviewActionId}`,
        status: "active",
        created_by: reviewActionId,
        created_at: at,
      };
      file.rules.push(rule);
      return { value: rule, write: true };
    });
  }

  /** Retire an active rule without a replacement. Idempotent per action id. */
  async supersede(ruleId: string, reviewActionId: string): Promise<Rule> {
    needReview(reviewActionId, "supersede");
    return await this.#locked((file) => {
      const r = file.rules.find((x) => x.id === ruleId);
      if (!r) throw new RuleStoreError(`no rule ${ruleId}`);
      if (r.status === "superseded") {
        if (r.superseded_by === reviewActionId) return { value: r, write: false };
        throw new RuleStoreError(`rule ${ruleId} is already superseded`);
      }
      r.status = "superseded";
      r.superseded_by = reviewActionId;
      r.superseded_at = this.#now().toISOString();
      return { value: r, write: true };
    });
  }

  /**
   * The rules that were active at `isoTime` (R10b: the store as of a judgment's issue time).
   * Whatever `excludingAction` (the judgment's own RULE_REVIEW) wrote is left out, and a rule it
   * retired still counts as active.
   */
  async rulesAsOf(isoTime: string, excludingAction?: string): Promise<Rule[]> {
    const t = Date.parse(isoTime);
    if (Number.isNaN(t)) throw new RuleStoreError(`bad time ${isoTime}`);
    return (await this.#read()).rules.filter((r) => {
      if (excludingAction !== undefined && r.created_by === excludingAction) return false;
      if (Date.parse(r.created_at) > t) return false;
      if (r.superseded_at === undefined) return true;
      if (excludingAction !== undefined && r.superseded_by === excludingAction) return true;
      return Date.parse(r.superseded_at) > t;
    });
  }

  async #locked<T>(
    fn: (file: FileShape) => { value: T; write: boolean },
  ): Promise<T> {
    const release = await acquireDirLock({
      ...this.#lockOpts,
      dir: `${this.#path}.lock`,
      what: "rule store",
    });
    try {
      const file = await this.#read();
      const out = fn(file);
      if (out.write) await this.#write(file);
      return out.value;
    } finally {
      await release();
    }
  }

  async #write(file: FileShape): Promise<void> {
    const slash = this.#path.lastIndexOf("/");
    const dir = slash > 0 ? this.#path.slice(0, slash) : ".";
    await Deno.mkdir(dir, { recursive: true });
    const tmp = `${this.#path}.${crypto.randomUUID()}.tmp`;
    try {
      await Deno.writeTextFile(tmp, JSON.stringify(file, null, 2) + "\n", { createNew: true });
      await Deno.rename(tmp, this.#path);
    } catch (e) {
      try {
        await Deno.remove(tmp);
      } catch { /* nothing to clean */ }
      throw e;
    }
  }
}
