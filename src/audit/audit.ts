// `baton audit` (spec §1 L2, §3.5): reads each session's transcript from a cursor and
//   (a) lists human turns, by provenance (a turn is matched to a delivery record of the same
//       session by text hash; unmatched, non-harness user turns are human turns),
//   (b) lists state-changing Bash commands that match no issued L1 action (R10a).
// Output is appended to `audit.jsonl` in the state dir; the cursor is `audit-cursor.json`.
// Detection only: nothing here blocks anything.

import type { ActionRecord, Clock, DeliveryEvent, LogEvent } from "../log/actions.ts";
import { writeAll } from "../log/write_all.ts";
import { analyzeCommand, type Category, normalizePrinted } from "./classify.ts";
import { textHash } from "./hash.ts";
import { readSubagents, type SubagentMark, type SubagentSummary } from "./subagents.ts";
import { offsetAtTime, readTranscript, type ToolUse, type UserTurn } from "./transcript.ts";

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
    /** `at` of a queued attachment paired with this user line: accounted for by this record. */
    queued_at?: string;
    /**
     * Only for a turn that is exactly `<command> <word>` of a command on the allowlist
     * (`handledCommands` of dispatch-policy.json): the command and its one argument word, the
     * precedent key a `receive_other` rule can be written for (bt-rcq.53). Nothing else of a turn's
     * text is ever stored.
     */
    command?: string;
    arg?: string;
  }
  | {
    type: "offtable";
    /** Hash of the sub-agent file the call was in; absent: the session's own transcript. */
    subagent?: string;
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
    /** Hash of the sub-agent file the call was in; absent: the session's own transcript. */
    subagent?: string;
    key: string;
    session: string;
    at: string;
    count: number;
    /** What they were (category, program, short sub); absent in records written before bt-rcq.55. */
    what?: { category: Category; program: string; sub?: string }[];
  }
  | {
    /** A printed command line consumed by one run command (at most once per action line). */
    type: "command_match";
    /** Hash of the sub-agent file the call was in; absent: the session's own transcript. */
    subagent?: string;
    key: string;
    session: string;
    action: string;
    line_hash: string;
    at: string;
    /** `id_hash` of the tool occurrence that consumed it; absent when the occurrence has no id. */
    tool?: string;
  }
  | {
    type: "delivery_match";
    key: string;
    delivery: string;
    session: string;
    turn_at: string;
    /** `at` of a queued attachment paired with the matched user line: accounted for by this record. */
    queued_at?: string;
    /** The matched turn was a queued attachment (its user-line copy may still arrive). */
    queued?: true;
  }
  | {
    /** A Bash tool occurrence already audited; `id_hash` is the hash of its tool_use id. */
    type: "tool_audited";
    /** Hash of the sub-agent file the call was in; absent: the session's own transcript. */
    subagent?: string;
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
  /** Malformed lines, the sub-agent files' included. */
  malformed: number;
  /** Absent: a run written before sub-agent files were read. */
  subagents?: SubagentSummary;
}

// ---- off-table matching (R10a) --------------------------------------------------

export interface OffTable {
  category: Category;
  program: string;
  sub?: string;
  /** The normalized command words. In memory only: `runAudit` stores their hash, never this. */
  normalized: string;
  /** `lineKey` of those words: what a printed line is consumed by. In memory only. */
  line?: string;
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

/** One command the classifier could not read: enough to see why, never the arguments (bt-rcq.55 L2). */
export interface UnclassifiedSeg {
  category: Category;
  program: string;
  sub?: string;
}

export interface CommandAudit {
  offTable: OffTable[];
  matched: number;
  unclassified: number;
  /** What each unclassified one was (category, program, short sub; no argument text). */
  unclassifiedSegs: UnclassifiedSeg[];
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
  const res: CommandAudit = {
    offTable: [],
    matched: 0,
    unclassified: 0,
    unclassifiedSegs: [],
    consumed: [],
  };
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
    if (cls.kind === "unclassified") {
      res.unclassified++;
      res.unclassifiedSegs.push({
        category: cls.category,
        program: cls.program,
        sub: storableSub(cls.sub),
      });
    }
    if (cls.kind !== "state_changing") continue;
    // A redirection the command adds is never covered by the authorization of its base command:
    // it is audited as a write of its own.
    const redirected = () => {
      if (seg.redirect === "state_changing") {
        res.offTable.push({ category: "other", program: "<redirect>", normalized: "<redirect>" });
      } else if (seg.redirect === "unclassified") {
        res.unclassified++;
        res.unclassifiedSegs.push({ category: "other", program: "<redirect>" });
      }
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
      before.some((a) =>
        // An orchestrator's `WORK judge` is about a scene, not task work: it authorizes nothing.
        a.kind === "WORK" && a.detail !== "judge" &&
        (!a.done_at || Date.parse(a.done_at) >= at - skew)
      );
    if (printed || inWork) {
      res.matched++;
    } else {
      res.offTable.push({
        category: cls.category,
        program: cls.program,
        sub: storableSub(cls.sub),
        normalized: seg.normalized.join(" "),
        line,
      });
    }
    redirected();
  }
  return res;
}

// ---- human-turn provenance (spec §1 L2) ------------------------------------------

/** The argument word kept in a record: a plain word, so no free text or secret lands in L2. */
const ARG_WORD_RE = /^[\p{L}\p{N}_-]{1,32}$/u;

/**
 * `{command, arg}` of a turn that is exactly `<command> <word>` with the command on `allow`
 * (bt-rcq.53); undefined for every other turn. A turn with more text (a remark that merely starts
 * with the command) or with an argument that is not a plain word keeps only its text hash.
 */
export function handledCommandOf(
  text: string,
  allow: readonly string[] | undefined,
): { command: string; arg: string } | undefined {
  if (!allow || allow.length === 0) return undefined;
  const m = /^(\/\S+)\s+(\S+)$/.exec(text.trim());
  if (!m || !allow.includes(m[1]) || !ARG_WORD_RE.test(m[2])) return undefined;
  return { command: m[1], arg: m[2] };
}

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
      await writeAll(
        f,
        new TextEncoder().encode(prefix + fresh.map((r) => JSON.stringify(r)).join("\n") + "\n"),
      );
    } finally {
      f.close();
    }
    return fresh.length;
  }

  /** The cursor file: the files' cursors and, per parent cursor key, its sub-agents' mark. */
  async state(): Promise<
    { files: Record<string, number>; subagents: Record<string, SubagentMark> }
  > {
    let data: { version?: unknown; files?: unknown; subagents?: unknown } | undefined;
    try {
      data = JSON.parse(await Deno.readTextFile(this.cursorPath));
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound || e instanceof SyntaxError)) throw e;
    }
    const obj = <T>(v: unknown) =>
      (data?.version === 1 && v && typeof v === "object" ? v : {}) as Record<string, T>;
    return { files: obj<number>(data?.files), subagents: obj<SubagentMark>(data?.subagents) };
  }

  async saveCursors(
    files: Record<string, number>,
    subagents: Record<string, SubagentMark> = {},
  ): Promise<void> {
    const tmp = `${this.cursorPath}.${crypto.randomUUID()}.tmp`;
    try {
      await Deno.writeTextFile(tmp, JSON.stringify({ version: 1, files, subagents }) + "\n", {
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
  /** Slash commands whose `<command> <word>` turns carry `command` / `arg` (bt-rcq.53). */
  handledCommands?: readonly string[];
  /**
   * A session with no cursor yet starts at its first transcript line at or after this time, so
   * input from before baton was adopted is not classified (bt-rcq.54). Ignored once a cursor exists.
   */
  from?: string;
  /** Bytes of sub-agent files read per session and run (default SUBAGENT_BYTES_PER_RUN). */
  subagentBytes?: number;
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

interface Consumption {
  at: string;
  /** When the action that printed the line was issued. */
  issued: string;
}

/** `at`, or the later use of an allowance that the call at `at` could have taken itself. */
function datedAt(consumed: Consumption[], at: string): string {
  let dated = at;
  for (const c of consumed) {
    if (Date.parse(c.issued) > Date.parse(at)) continue;
    if (Date.parse(c.at) > Date.parse(dated)) dated = c.at;
  }
  return dated;
}

export async function runAudit(deps: AuditDeps): Promise<AuditSummary> {
  const { store } = deps;
  // one read: a cursor from before another run's save must not meet that run's mark
  const { files: cursors, subagents: marks } = await store.state();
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
  const nextMarks = { ...marks };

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
  // When each session last ran each printed line under an allowance (see `datedAt`).
  const consumedAt = new Map<string, Consumption[]>();
  const issuedAt = new Map(actions.map((a) => [a.id, a.issued_at]));
  const consumedNow = (session: string, action: string, line: string, at: string) => {
    const issued = issuedAt.get(action);
    if (issued === undefined) return;
    const k = usedKey(session, line);
    consumedAt.set(k, [...consumedAt.get(k) ?? [], { at, issued }]);
  };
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
      consumedNow(r.session, r.action, line, r.at);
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
  // Queued copies already consumed; filled per session below, from the copies whose evidence is
  // in the log (an accounting record is trusted only with the evidence it accounts for).
  const consumedQueued = new Set<string>();
  const deliveryHash = new Map(deliveries.map((d) => [d.id, d.text_hash]));

  for (const s of deps.sessions) {
    if (!s.transcript) {
      summary.missing.push(s.id);
      continue;
    }
    // Cursors are keyed by a hash of the path, so no path is written to the state files either.
    const cursorKey = await textHash(s.transcript);
    const known = cursors[cursorKey];
    const start = known ??
      (deps.from !== undefined ? await offsetAtTime(s.transcript, deps.from) : 0);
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
    const agents = await readSubagents({
      transcript: s.transcript,
      parentAudited: known !== undefined,
      mark: marks[cursorKey],
      cursors,
      from: deps.from,
      clock: deps.clock,
      limit: deps.subagentBytes,
    });
    if (agents.unreadable) summary.missing.push(s.id);
    Object.assign(nextCursors, agents.cursors);
    nextMarks[cursorKey] = agents.mark;
    // The session's own calls and its sub-agents' in the order they were made: a printed line is
    // consumed by whichever ran it first.
    const calls: { tu: ToolUse; file: string; subagent?: string }[] = r.toolUses.map((tu) => ({
      tu,
      file: cursorKey,
    }));
    if (agents.toolUses.length > 0) {
      for (const a of agents.toolUses) {
        calls.push({ tu: a.tu, file: a.file, subagent: a.file });
      }
      calls.sort((a, b) => Date.parse(a.tu.at) - Date.parse(b.tu.at));
    }
    for (const { tu, file, subagent } of calls) {
      const origin = subagent === undefined ? {} : { subagent };
      // Replay safety: an occurrence audited before (crash between append and cursor save, or a
      // shortened file read again) is skipped before it can consume an allowance or be classified.
      let idHash: string | undefined;
      // An occurrence without a tool_use id is identified by its transcript position (the path hash
      // and the byte position), which is the same in a replay; it gets the same completion marker
      // and allowance ownership as one with an id.
      if (tu.command !== undefined && (tu.id !== undefined || tu.pos !== undefined)) {
        idHash = await textHash(
          tu.id !== undefined ? `tool_use:${tu.id}` : `tool_pos:${file}:${tu.pos}`,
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
        consumedNow(s.id, m.action, m.line, tu.at);
        const key = `cm:${s.id}:${occId}:${cmIdx++}`;
        evidence.push(key);
        records.push({
          type: "command_match",
          ...origin,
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
          ...origin,
          key,
          session: s.id,
          // A call read late (a sub-agent backlog) finds its printed line already consumed by a
          // later one. The excess execution is the later of them: date it so, or a report window
          // starting between the two would leave the violation out.
          at: datedAt(consumedAt.get(usedKey(s.id, o.line ?? "")) ?? [], tu.at),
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
          ...origin,
          key,
          session: s.id,
          at: tu.at,
          count: c.unclassified,
          what: c.unclassifiedSegs,
        });
      }
      // The completion marker goes last, after all of the occurrence's evidence.
      if (idHash !== undefined) {
        records.push({
          type: "tool_audited",
          ...origin,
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
    // A human_turn of a queued attachment (or a delivery_match flagged `queued`) is itself the
    // evidence that the prompt was queued: when its queued_turn was cut off, it stands in for it,
    // so the user-line copy that arrives later is still absorbed.
    for (const p of prior) {
      if (!("session" in p) || p.session !== s.id) continue;
      if (p.type === "human_turn" && p.source === "queued_command") {
        if (!mineQueued.some((m) => m.at === p.at && m.text_hash === p.text_hash)) {
          mineQueued.push({
            type: "queued_turn",
            key: `hq:${p.key}`,
            session: s.id,
            at: p.at,
            text_hash: p.text_hash,
          });
        }
      } else if (p.type === "delivery_match" && p.queued === true) {
        const h = deliveryHash.get(p.delivery);
        if (h && !mineQueued.some((m) => m.delivery === p.delivery)) {
          mineQueued.push({
            type: "queued_turn",
            key: `dq:${p.key}`,
            session: s.id,
            at: p.turn_at,
            text_hash: h,
            delivery: p.delivery,
          });
        }
      }
    }
    const seenTurns = new Set<string>();
    // Evidence: the human turns (a human_turn also stands for the attachment paired with its
    // line, `queued_at`) and the delivery matches that are in the log.
    const humanAt = new Set<string>();
    const matchedDeliveries = new Set<string>();
    for (const p of prior) {
      if (!("session" in p) || p.session !== s.id) continue;
      if (p.type === "human_turn") {
        humanAt.add(`${p.at}|${p.text_hash}`);
        if (p.queued_at !== undefined) humanAt.add(`${p.queued_at}|${p.text_hash}`);
      } else if (p.type === "delivery_match") {
        matchedDeliveries.add(p.delivery);
      }
    }
    const queuedEvidence = (q: Extract<AuditRecord, { type: "queued_turn" }>) =>
      humanAt.has(`${q.at}|${q.text_hash}`) ||
      (q.delivery !== undefined && matchedDeliveries.has(q.delivery));
    // A queued_copy is trusted only when its queued_turn is in the log and the prompt it accounts
    // for is evidenced (the queued turn's own evidence, or the human turn of the copied line).
    const trustedCopies = new Set<string>();
    for (const p of prior) {
      if (p.type !== "queued_copy" || p.session !== s.id) continue;
      const q = mineQueued.find((m) => m.key === p.queued);
      if (q && (queuedEvidence(q) || humanAt.has(`${p.turn_at}|${q.text_hash}`))) {
        trustedCopies.add(p.queued);
        consumedQueued.add(p.queued);
        seenTurns.add(`${p.turn_at}|${q.text_hash}`);
      }
    }
    for (const p of prior) {
      if (!("session" in p) || p.session !== s.id) continue;
      if (p.type === "delivery_match") {
        const h = deliveryHash.get(p.delivery);
        if (h) {
          seenTurns.add(`${p.turn_at}|${h}`);
          if (p.queued_at !== undefined) seenTurns.add(`${p.queued_at}|${h}`);
        }
      } else if (p.type === "human_turn") {
        seenTurns.add(`${p.at}|${p.text_hash}`);
        if (p.queued_at !== undefined) seenTurns.add(`${p.queued_at}|${p.text_hash}`);
      } else if (p.type === "queued_turn") {
        // Trusted only with the evidence it stands for: the human turn, the delivery match, or a
        // trusted queued copy. A bare queued_turn (an append cut before the rest) does not account
        // for the prompt; the turn is derived again (its user-line copy is still absorbed below).
        if (queuedEvidence(p) || trustedCopies.has(p.key)) seenTurns.add(`${p.at}|${p.text_hash}`);
      }
    }
    // One logical unit per session is appended in one write, evidence first: delivery matches and
    // human turns (which also account for a paired attachment), then the accounting records
    // (queued_turn, queued_copy) that are trusted on replay only when that evidence is in the log.
    const accounting: AuditRecord[] = [];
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
            accounting.push({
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
    for (const m of prov.matched) taken.add(m.delivery);
    // `at` of the attachment paired with a user line (matched or human), keyed by that line.
    const pairedAt = new Map<HashedTurn, string>();
    for (const m of prov.matched) {
      if (m.turn.source !== "queued_command") continue;
      accounting.push({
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
      pairedAt.set(best.turn, a.at);
      const qkey = keyOf("q", a.at, a.hash);
      accounting.push({
        type: "queued_turn",
        key: qkey,
        session: s.id,
        at: a.at,
        text_hash: a.hash,
        ...(best.delivery === undefined ? {} : { delivery: best.delivery }),
      });
      accounting.push({
        type: "queued_copy",
        key: `qc:${qkey}`,
        session: s.id,
        queued: qkey,
        turn_at: best.turn.at,
      });
      consumedQueued.add(qkey);
    }
    summary.deliveriesMatched += prov.matched.length;
    // Evidence first: the delivery matches and human turns, each carrying the attachment paired
    // with its line, so any prefix of the unit accounts for every prompt it names.
    for (const m of prov.matched) {
      const qa = pairedAt.get(m.turn);
      records.push({
        type: "delivery_match",
        key: `match:${m.delivery}`,
        delivery: m.delivery,
        session: s.id,
        turn_at: m.turn.at,
        ...(qa === undefined ? {} : { queued_at: qa }),
        ...(m.turn.source === "queued_command" ? { queued: true as const } : {}),
      });
    }
    for (const t of prov.human) {
      const qa = pairedAt.get(t);
      records.push({
        type: "human_turn",
        key: keyOf("human", t.at, t.hash),
        session: s.id,
        at: t.at,
        text_hash: t.hash,
        source: t.source,
        request: null,
        ...(qa === undefined ? {} : { queued_at: qa }),
        ...handledCommandOf(t.text, deps.handledCommands),
      });
      if (t.source !== "queued_command") continue;
      accounting.push({
        type: "queued_turn",
        key: keyOf("q", t.at, t.hash),
        session: s.id,
        at: t.at,
        text_hash: t.hash,
      });
    }
    // The accounting records go last (queued_turn before its queued_copy).
    records.push(...accounting);
    summary.newHumanTurns += prov.human.length;
    summary.newOffTable += n;
    summary.matchedCommands += matched;
    summary.unclassified += unclassified;
    summary.sessions.push({
      session: s.id,
      path_hash: cursorKey,
      offset: r.offset,
      turns: r.turns.length,
      tool_uses: calls.length,
      matched_commands: matched,
      unclassified,
      malformed: r.malformed + agents.malformed,
      subagents: agents.summary,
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
  await store.saveCursors(nextCursors, nextMarks);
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
