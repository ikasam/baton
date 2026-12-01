// `baton audit` (spec §1 L2, §3.5): reads each session's transcript from a cursor and
//   (a) lists human turns, by provenance (a turn is matched to a delivery record of the same
//       session by text hash; unmatched, non-harness user turns are human turns),
//   (b) lists state-changing Bash commands that match no issued L1 action (R10a).
// Output is appended to `audit.jsonl` in the state dir; the cursor is `audit-cursor.json`.
// Detection only: nothing here blocks anything.

import type { ActionRecord, Clock, DeliveryEvent, LogEvent } from "../log/actions.ts";
import { analyzeCommand, type Category, normalizePrinted } from "./classify.ts";
import { textHash } from "./hash.ts";
import { readTranscript, type ToolUse, type UserTurn } from "./transcript.ts";

// ---- records -----------------------------------------------------------------

export type AuditRecord =
  | {
    type: "human_turn";
    key: string;
    session: string;
    at: string;
    text_hash: string;
    source: string;
    /** Mapping a turn to a request is child 4. */
    request: null;
  }
  | {
    type: "offtable";
    key: string;
    session: string;
    at: string;
    category: Category;
    program: string;
    sub?: string;
    /** sha256 hex of the normalized command words. No argument or command text is stored. */
    command: string;
  }
  | {
    /** Commands of one occurrence the classifier could not read (R10(a) unknown); count only. */
    type: "unclassified";
    key: string;
    session: string;
    at: string;
    count: number;
  }
  | {
    /** A printed command line consumed by one run command (at most once per action line). */
    type: "command_match";
    key: string;
    session: string;
    action: string;
    line_hash: string;
    at: string;
    /** `id_hash` of the tool occurrence that consumed it; absent when the occurrence has no id. */
    tool?: string;
  }
  | { type: "delivery_match"; key: string; delivery: string; session: string; turn_at: string }
  | {
    /** A Bash tool occurrence already audited; `id_hash` is the hash of its tool_use id. */
    type: "tool_audited";
    key: string;
    session: string;
    id_hash: string;
    at: string;
    /**
     * Keys of the evidence records (offtable / command_match) of this occurrence. The marker is
     * written after them and is trusted only when every one of them is in the log; a marker
     * without this list (older order) is never trusted.
     */
    evidence?: string[];
  }
  | {
    /** A queued prompt that was counted (matched to `delivery`, or human); hash only. */
    type: "queued_turn";
    key: string;
    session: string;
    at: string;
    text_hash: string;
    delivery?: string;
  }
  | {
    /** The later user line that was recognized as the copy of queued turn `queued`. */
    type: "queued_copy";
    key: string;
    session: string;
    queued: string;
    turn_at: string;
  }
  | {
    type: "audit_run";
    key: string;
    at: string;
    sessions: AuditedSession[];
    missing: string[];
  };

export interface AuditedSession {
  session: string;
  /** sha256 hex of the transcript path (the path itself is never stored). */
  path_hash: string;
  /** Byte offset after the last line read. */
  offset: number;
  turns: number;
  tool_uses: number;
  matched_commands: number;
  unclassified: number;
  malformed: number;
}

// ---- off-table matching (R10a) --------------------------------------------------

export interface OffTable {
  category: Category;
  program: string;
  sub?: string;
  /** The normalized command words. In memory only: `runAudit` stores their hash, never this. */
  normalized: string;
}

/** `allowInWork` default: committing is the work itself. `git push` is deliberately not here. */
export const DEFAULT_ALLOW_IN_WORK = ["git add", "git commit"];

export interface MatchOptions {
  /**
   * Allowed while a WORK action is open: a category ("git") or a `<program> <sub>` pair
   * ("git commit"). Default: DEFAULT_ALLOW_IN_WORK (`git add`, `git commit`).
   */
  allowInWork?: string[];
  /**
   * A command is never matched to an action issued after it. This is the tolerated clock skew
   * for sources whose timestamps are rounded down (use 999 for whole-second timestamps). Default
   * 0: transcript tool calls carry millisecond timestamps and always follow the `next` that
   * printed the line.
   */
  skewMs?: number;
  /**
   * Printed lines consumed so far, keyed by `usedKey(action, line)`. A line printed once in an
   * action's `commands` is consumed by one run command; the same line printed n times by n.
   * Shared across the commands of a run (and seeded from earlier runs) by `runAudit`.
   */
  used?: Map<string, number>;
}

export interface CommandAudit {
  offTable: OffTable[];
  matched: number;
  unclassified: number;
  /** Printed lines this call consumed (`line` is `lineKey` of the normalized words). */
  consumed: { action: string; line: string }[];
}

const sameWords = (a: string[], b: string[]) =>
  a.length === b.length && a.every((w, i) => w === b[i]);

export const lineKey = (words: string[]) => JSON.stringify(words);
export const usedKey = (action: string, line: string) => `${action}\u0000${line}`;

/** `sub` is kept only when it is made of short lowercase verb words (at most two). */
function storableSub(sub: string | undefined): string | undefined {
  return sub !== undefined && /^[a-z][a-z-]{0,19}( [a-z][a-z-]{0,19})?$/.test(sub)
    ? sub
    : undefined;
}

/**
 * Match every state-changing segment of one Bash tool use to the session's issued actions. A
 * segment matches when it equals (after dropping --state-dir/--beads-dir) one of the printed
 * `commands` of an action issued at or before it, or is a `baton next|done|task|tick|audit`
 * call. `actions` must be the session's own.
 */
export function auditCommand(
  tu: ToolUse,
  actions: ActionRecord[],
  opts: MatchOptions = {},
): CommandAudit {
  const res: CommandAudit = { offTable: [], matched: 0, unclassified: 0, consumed: [] };
  if (tu.command === undefined) return res;
  const at = Date.parse(tu.at);
  const skew = opts.skewMs ?? 0;
  const used = opts.used ?? new Map<string, number>();
  const allow = opts.allowInWork ?? DEFAULT_ALLOW_IN_WORK;
  // Newest first: the latest action that printed a line is the one that answers for it.
  const before = actions
    .filter((a) => Date.parse(a.issued_at) <= at + skew)
    .sort((a, b) => Date.parse(b.issued_at) - Date.parse(a.issued_at));
  for (const seg of analyzeCommand(tu.command)) {
    const { cls } = seg;
    if (cls.kind === "unclassified") res.unclassified++;
    if (cls.kind !== "state_changing") continue;
    // A redirection the command adds is never covered by the authorization of its base command:
    // it is audited as a write of its own.
    const redirected = () => {
      if (seg.redirect === "state_changing") {
        res.offTable.push({ category: "other", program: "<redirect>", normalized: "<redirect>" });
      } else if (seg.redirect === "unclassified") res.unclassified++;
    };
    if (cls.selfMatched) {
      res.matched++;
      redirected();
      continue;
    }
    const line = lineKey(seg.normalized);
    let printed = false;
    for (const a of before) {
      const cap = a.commands.filter((c) => sameWords(normalizePrinted(c), seg.normalized)).length;
      const k = usedKey(a.id, line);
      if (cap === 0 || (used.get(k) ?? 0) >= cap) continue;
      used.set(k, (used.get(k) ?? 0) + 1);
      res.consumed.push({ action: a.id, line });
      printed = true;
      break;
    }
    const inWork = !printed &&
      (allow.includes(cls.category) || allow.includes(`${cls.program} ${cls.sub}`)) &&
      before.some((a) => a.kind === "WORK" && (!a.done_at || Date.parse(a.done_at) >= at - skew));
    if (printed || inWork) {
      res.matched++;
    } else {
      res.offTable.push({
        category: cls.category,
        program: cls.program,
        sub: storableSub(cls.sub),
        normalized: seg.normalized.join(" "),
      });
    }
    redirected();
  }
  return res;
}

// ---- human-turn provenance (spec §1 L2) ------------------------------------------

export interface HashedTurn extends UserTurn {
  hash: string;
}

export interface Provenance {
  matched: { delivery: string; turn: HashedTurn }[];
  human: HashedTurn[];
}

const QUEUE_DEDUPE_MS = 10 * 60 * 1000;

/**
 * "A turn is matched by provenance, not by content alone: it is the first user turn in that
 * session after the record's delivered_at with the same text hash, and each delivery record
 * matches at most one turn." (spec §1, L2). `turns` and `deliveries` are one session's;
 * `taken` holds delivery ids matched in an earlier audit run. Harness turns are never human.
 * A queued prompt that also appears as a user line with the same hash counts once.
 */
export function matchProvenance(
  turns: HashedTurn[],
  deliveries: Pick<DeliveryEvent, "id" | "text_hash" | "delivered_at">[],
  taken: ReadonlySet<string> = new Set(),
): Provenance {
  const people = turns.filter((t) => t.harness === null);
  const users = people.filter((t) => t.source === "user");
  const cands = people.filter((t) =>
    t.source === "user" ||
    !users.some((u) =>
      u.hash === t.hash && Math.abs(Date.parse(u.at) - Date.parse(t.at)) <= QUEUE_DEDUPE_MS
    )
  ).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const used = new Set<HashedTurn>();
  const matched: Provenance["matched"] = [];
  const open = deliveries
    .filter((d) => !taken.has(d.id))
    .sort((a, b) => Date.parse(a.delivered_at) - Date.parse(b.delivered_at));
  for (const d of open) {
    const from = Date.parse(d.delivered_at);
    const t = cands.find((c) => !used.has(c) && c.hash === d.text_hash && Date.parse(c.at) >= from);
    if (t) {
      used.add(t);
      matched.push({ delivery: d.id, turn: t });
    }
  }
  return { matched, human: cands.filter((c) => !used.has(c)) };
}

// ---- stores --------------------------------------------------------------------

export class AuditStore {
  readonly logPath: string;
  readonly cursorPath: string;

  constructor(stateDir: string) {
    this.logPath = `${stateDir}/audit.jsonl`;
    this.cursorPath = `${stateDir}/audit-cursor.json`;
  }

  async records(): Promise<AuditRecord[]> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.logPath);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return [];
      throw e;
    }
    const out: AuditRecord[] = [];
    const seen = new Set<string>();
    for (const line of text.split("\n")) {
      if (line === "") continue;
      try {
        const r = JSON.parse(line) as AuditRecord;
        if (r && typeof r.key === "string" && !seen.has(r.key)) {
          seen.add(r.key);
          out.push(r);
        }
      } catch { /* a torn line from a crash */ }
    }
    return out;
  }

  /** Append records whose key is not already present, one write, never touching earlier bytes. */
  async append(recs: AuditRecord[]): Promise<number> {
    const known = new Set((await this.records()).map((r) => r.key));
    const fresh = recs.filter((r) => !known.has(r.key));
    if (fresh.length === 0) return 0;
    const slash = this.logPath.lastIndexOf("/");
    if (slash > 0) await Deno.mkdir(this.logPath.slice(0, slash), { recursive: true });
    const f = await Deno.open(this.logPath, { append: true, read: true, create: true });
    try {
      let prefix = "";
      const size = (await f.stat()).size;
      if (size > 0) {
        await f.seek(size - 1, Deno.SeekMode.Start);
        const last = new Uint8Array(1);
        await f.read(last);
        if (last[0] !== 0x0a) prefix = "\n"; // terminate a torn tail
      }
      await f.write(
        new TextEncoder().encode(prefix + fresh.map((r) => JSON.stringify(r)).join("\n") + "\n"),
      );
    } finally {
      f.close();
    }
    return fresh.length;
  }

  async cursors(): Promise<Record<string, number>> {
    try {
      const data = JSON.parse(await Deno.readTextFile(this.cursorPath));
      return data?.version === 1 && data.files && typeof data.files === "object" ? data.files : {};
    } catch (e) {
      if (e instanceof Deno.errors.NotFound || e instanceof SyntaxError) return {};
      throw e;
    }
  }

  async saveCursors(files: Record<string, number>): Promise<void> {
    const tmp = `${this.cursorPath}.${crypto.randomUUID()}.tmp`;
    try {
      await Deno.writeTextFile(tmp, JSON.stringify({ version: 1, files }) + "\n", {
        createNew: true,
      });
      await Deno.rename(tmp, this.cursorPath);
    } catch (e) {
      try {
        await Deno.remove(tmp);
      } catch { /* nothing to clean */ }
      throw e;
    }
  }
}

// ---- run -----------------------------------------------------------------------

export interface AuditDeps {
  clock: Clock;
  store: AuditStore;
  /** Sessions to audit and where their transcript is (undefined: not known). */
  sessions: { id: string; transcript?: string }[];
  /** L1 events (deliveries) and the action table. */
  events(): Promise<LogEvent[]>;
  actions(): Promise<Map<string, ActionRecord>>;
  match?: MatchOptions;
}

export interface AuditSummary {
  newHumanTurns: number;
  newOffTable: number;
  matchedCommands: number;
  unclassified: number;
  deliveriesMatched: number;
  missing: string[];
  sessions: AuditedSession[];
}

export async function runAudit(deps: AuditDeps): Promise<AuditSummary> {
  const { store } = deps;
  const cursors = await store.cursors();
  const prior = await store.records();
  const taken = new Set(
    prior.filter((r) => r.type === "delivery_match").map((r) =>
      (r as { delivery: string }).delivery
    ),
  );
  const events = await deps.events();
  const deliveries = events.filter((e): e is DeliveryEvent => e.type === "delivery");
  const actions = [...(await deps.actions()).values()];

  const summary: AuditSummary = {
    newHumanTurns: 0,
    newOffTable: 0,
    matchedCommands: 0,
    unclassified: 0,
    deliveriesMatched: 0,
    missing: [],
    sessions: [],
  };
  const records: AuditRecord[] = [];
  const nextCursors = { ...cursors };

  // Printed lines already consumed by earlier runs (only hashes are stored, so rebuild the
  // hash -> line map from the actions' own `commands`).
  const used = new Map<string, number>();
  const lineOfHash = new Map<string, string>();
  for (const a of actions) {
    for (const c of a.commands) {
      const line = lineKey(normalizePrinted(c));
      lineOfHash.set(`${a.id}|${await textHash(line)}`, line);
    }
  }
  // An allowance counts as consumed only when the occurrence that consumed it has a valid
  // completion marker (all of its evidence present). A command_match left by an interrupted
  // append has no such marker: its occurrence is audited again and recomputes the consumption
  // under the same content-derived key, so the stale record is neither seeded nor double counted.
  const priorKeySet = new Set(prior.map((r) => r.key));
  const trustedTools = new Set<string>();
  for (const r of prior) {
    if (
      r.type === "tool_audited" && Array.isArray(r.evidence) &&
      r.evidence.every((k) => priorKeySet.has(k))
    ) trustedTools.add(`${r.session}|${r.id_hash}`);
  }
  for (const r of prior) {
    if (r.type !== "command_match") continue;
    // `tool` absent: an occurrence without an id, which has no marker and is never replayed.
    if (r.tool !== undefined && !trustedTools.has(`${r.session}|${r.tool}`)) continue;
    const line = lineOfHash.get(`${r.action}|${r.line_hash}`);
    if (line !== undefined) {
      used.set(usedKey(r.action, line), (used.get(usedKey(r.action, line)) ?? 0) + 1);
    }
  }

  const seenTools = new Set<string>();
  const priorKeys = new Set(prior.map((r) => r.key));
  for (const r of prior) {
    // Trusted only with complete evidence; otherwise the occurrence is audited again.
    if (
      r.type === "tool_audited" && Array.isArray(r.evidence) &&
      r.evidence.every((k) => priorKeys.has(k))
    ) seenTools.add(`${r.session}|${r.id_hash}`);
  }
  const consumedQueued = new Set<string>();
  for (const r of prior) if (r.type === "queued_copy") consumedQueued.add(r.queued);
  const deliveryHash = new Map(deliveries.map((d) => [d.id, d.text_hash]));

  for (const s of deps.sessions) {
    if (!s.transcript) {
      summary.missing.push(s.id);
      continue;
    }
    // Cursors are keyed by a hash of the path, so no path is written to the state files either.
    const cursorKey = await textHash(s.transcript);
    const start = cursors[cursorKey] ?? 0;
    const r = await readTranscript(s.transcript, start);
    if (!r) {
      summary.missing.push(s.id);
      continue;
    }
    const mine = actions.filter((a) => a.session === s.id);
    // Keys are content-derived (time, hash, occurrence), so re-reading a rewritten or replayed
    // file never counts an event twice.
    const occ = new Map<string, number>();
    const keyOf = (prefix: string, when: string, h: string) => {
      const base = `${prefix}:${s.id}:${when}:${h.slice(0, 16)}`;
      const i = occ.get(base) ?? 0;
      occ.set(base, i + 1);
      return `${base}:${i}`;
    };
    let n = 0;
    let matched = 0;
    let unclassified = 0;
    for (const tu of r.toolUses) {
      // Replay safety: an occurrence audited before (crash between append and cursor save, or a
      // shortened file read again) is skipped before it can consume an allowance or be classified.
      let idHash: string | undefined;
      // An occurrence without a tool_use id is identified by its transcript position (the path hash
      // and the byte position), which is the same in a replay; it gets the same completion marker
      // and allowance ownership as one with an id.
      if (tu.command !== undefined && (tu.id !== undefined || tu.pos !== undefined)) {
        idHash = await textHash(
          tu.id !== undefined ? `tool_use:${tu.id}` : `tool_pos:${cursorKey}:${tu.pos}`,
        );
        const sk = `${s.id}|${idHash}`;
        if (seenTools.has(sk)) continue;
        seenTools.add(sk);
      }
      const c = auditCommand(tu, mine, { ...deps.match, used });
      matched += c.matched;
      unclassified += c.unclassified;
      const evidence: string[] = [];
      // Evidence keys: the occurrence's stable identity (hashed tool_use id, else its position in
      // the transcript) plus the segment index. No batch-local counter, so the keys are the same
      // in the original run and in a replay, and never collide between occurrences.
      const occId = idHash ?? `pos${tu.pos ?? `t${tu.at}`}`;
      let cmIdx = 0;
      let offIdx = 0;
      for (const m of c.consumed) {
        const key = `cm:${s.id}:${occId}:${cmIdx++}`;
        evidence.push(key);
        records.push({
          type: "command_match",
          key,
          session: s.id,
          action: m.action,
          line_hash: await textHash(m.line),
          at: tu.at,
          tool: idHash,
        });
      }
      for (const o of c.offTable) {
        n++;
        const command = await textHash(o.normalized);
        const key = `off:${s.id}:${occId}:${offIdx++}`;
        evidence.push(key);
        records.push({
          type: "offtable",
          key,
          session: s.id,
          at: tu.at,
          category: o.category,
          program: o.program,
          sub: o.sub,
          command,
        });
      }
      // What the classifier could not read is evidence too: persisted with the occurrence, so an
      // interrupted append can never leave a trusted marker without its uncertainty.
      if (c.unclassified > 0) {
        const key = `unc:${s.id}:${occId}`;
        evidence.push(key);
        records.push({
          type: "unclassified",
          key,
          session: s.id,
          at: tu.at,
          count: c.unclassified,
        });
      }
      // The completion marker goes last, after all of the occurrence's evidence.
      if (idHash !== undefined) {
        records.push({
          type: "tool_audited",
          key: `tu2:${s.id}:${idHash}`,
          session: s.id,
          id_hash: idHash,
          at: tu.at,
          evidence,
        });
      }
    }
    const allHashed: HashedTurn[] = [];
    for (const t of r.turns) allHashed.push({ ...t, hash: await textHash(t.text) });
    // Turns already accounted for by an earlier run: a replayed read must not count them again,
    // and a user line that is the copy of a queued prompt counted earlier is not a new turn.
    const mineQueued = prior.filter((p): p is Extract<AuditRecord, { type: "queued_turn" }> =>
      p.type === "queued_turn" && p.session === s.id
    );
    const seenTurns = new Set<string>();
    for (const p of prior) {
      if (p.type === "delivery_match" && p.session === s.id) {
        const h = deliveryHash.get(p.delivery);
        if (h) seenTurns.add(`${p.turn_at}|${h}`);
      } else if (p.type === "human_turn" && p.session === s.id) {
        seenTurns.add(`${p.at}|${p.text_hash}`);
      } else if (p.type === "queued_turn" && p.session === s.id) {
        // Trusted only with the evidence it stands for: the human turn, the delivery match, or the
        // queued copy. A bare queued_turn (an append cut before the rest) does not account for
        // the prompt; the turn is derived again (its user-line copy is still absorbed below).
        const withEvidence = prior.some((e) =>
          (e.type === "human_turn" && e.session === s.id && e.at === p.at &&
            e.text_hash === p.text_hash) ||
          (e.type === "delivery_match" && e.session === s.id && p.delivery !== undefined &&
            e.delivery === p.delivery) ||
          (e.type === "queued_copy" && e.session === s.id && e.queued === p.key)
        );
        if (withEvidence) seenTurns.add(`${p.at}|${p.text_hash}`);
      } else if (p.type === "queued_copy" && p.session === s.id) {
        const q = mineQueued.find((m) => m.key === p.queued);
        if (q) seenTurns.add(`${p.turn_at}|${q.text_hash}`);
      }
    }
    const hashed: HashedTurn[] = [];
    for (const t of [...allHashed].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
      if (t.harness === null) {
        if (seenTurns.has(`${t.at}|${t.hash}`)) continue;
        if (t.source === "user") {
          const q = mineQueued.find((m) =>
            !consumedQueued.has(m.key) && m.text_hash === t.hash &&
            Date.parse(m.at) <= Date.parse(t.at) &&
            Date.parse(t.at) - Date.parse(m.at) <= QUEUE_DEDUPE_MS
          );
          if (q) {
            consumedQueued.add(q.key);
            records.push({
              type: "queued_copy",
              key: `qc:${q.key}`,
              session: s.id,
              queued: q.key,
              turn_at: t.at,
            });
            continue;
          }
        }
      }
      hashed.push(t);
    }
    const prov = matchProvenance(
      hashed,
      deliveries.filter((d) => d.session === s.id),
      taken,
    );
    for (const m of prov.matched) {
      taken.add(m.delivery);
      records.push({
        type: "delivery_match",
        key: `match:${m.delivery}`,
        delivery: m.delivery,
        session: s.id,
        turn_at: m.turn.at,
      });
    }
    for (const m of prov.matched) {
      if (m.turn.source !== "queued_command") continue;
      records.push({
        type: "queued_turn",
        key: keyOf("q", m.turn.at, m.turn.hash),
        session: s.id,
        at: m.turn.at,
        text_hash: m.turn.hash,
        delivery: m.delivery,
      });
    }
    // An attachment that matchProvenance dropped in favor of its user line still carries the
    // delivery: persist the queued copy (hash + delivery id) so a replay that skips the matched
    // user line does not count the attachment as a new human turn.
    const kept = new Set<HashedTurn>([...prov.matched.map((m) => m.turn), ...prov.human]);
    // The same holds for a human-typed prompt: otherwise a replay that skips the recorded user
    // line would count its attachment as a second human turn.
    const userLines: { turn: HashedTurn; delivery?: string }[] = [
      ...prov.matched.map((m) => ({ turn: m.turn, delivery: m.delivery })),
      ...prov.human.map((turn) => ({ turn })),
    ];
    // Each attachment pairs with exactly one user line (the nearest unpaired one) and the pairing
    // is persisted at once as a queued_copy, so a later genuine prompt with the same text is not
    // taken for another copy of it.
    const paired = new Set<HashedTurn>();
    for (const a of hashed) {
      if (a.source !== "queued_command" || a.harness !== null || kept.has(a)) continue;
      let best: { turn: HashedTurn; delivery?: string } | undefined;
      let bestD = Infinity;
      for (const u of userLines) {
        if (u.turn.source !== "user" || paired.has(u.turn) || a.hash !== u.turn.hash) continue;
        const d = Math.abs(Date.parse(a.at) - Date.parse(u.turn.at));
        if (d > QUEUE_DEDUPE_MS || d >= bestD) continue;
        best = u;
        bestD = d;
      }
      if (!best) continue;
      paired.add(best.turn);
      const qkey = keyOf("q", a.at, a.hash);
      records.push({
        type: "queued_turn",
        key: qkey,
        session: s.id,
        at: a.at,
        text_hash: a.hash,
        ...(best.delivery === undefined ? {} : { delivery: best.delivery }),
      });
      records.push({
        type: "queued_copy",
        key: `qc:${qkey}`,
        session: s.id,
        queued: qkey,
        turn_at: best.turn.at,
      });
      consumedQueued.add(qkey);
    }
    summary.deliveriesMatched += prov.matched.length;
    // The human evidence goes first: a queued_turn is trusted on replay only when the human_turn
    // it stands for is in the log, so an append cut between the two re-derives the turn.
    prov.human.forEach((t) => {
      records.push({
        type: "human_turn",
        key: keyOf("human", t.at, t.hash),
        session: s.id,
        at: t.at,
        text_hash: t.hash,
        source: t.source,
        request: null,
      });
      if (t.source !== "queued_command") return;
      records.push({
        type: "queued_turn",
        key: keyOf("q", t.at, t.hash),
        session: s.id,
        at: t.at,
        text_hash: t.hash,
      });
    });
    summary.newHumanTurns += prov.human.length;
    summary.newOffTable += n;
    summary.matchedCommands += matched;
    summary.unclassified += unclassified;
    summary.sessions.push({
      session: s.id,
      path_hash: cursorKey,
      offset: r.offset,
      turns: r.turns.length,
      tool_uses: r.toolUses.length,
      matched_commands: matched,
      unclassified,
      malformed: r.malformed,
    });
    nextCursors[cursorKey] = r.offset;
  }
  const at = deps.clock().toISOString();
  records.push({
    type: "audit_run",
    key: `run:${at}:${records.length}`,
    at,
    sessions: summary.sessions,
    missing: summary.missing,
  });
  await store.append(records);
  await store.saveCursors(nextCursors);
  return summary;
}

/** Earliest Bash/other tool call of the transcript strictly after `since`, or null. */
export async function firstActivityAfter(path: string, since: string): Promise<string | null> {
  const r = await readTranscript(path, 0);
  if (!r) return null;
  const s = Date.parse(since);
  let best: string | null = null;
  for (const tu of r.toolUses) {
    if (Date.parse(tu.at) > s && (best === null || Date.parse(tu.at) < Date.parse(best))) {
      best = tu.at;
    }
  }
  return best;
}
