// The sub-agents of a session (L2). Claude Code writes each one to its own file,
// `<transcript without .jsonl>/subagents/**/*.jsonl`. The audit takes their tool calls as the
// parent session's; their user lines are never a person's turn. They are NOT read for the start of
// an action (`firstActivityAfter` reads the parent only): an unrelated sub-agent must not end a
// stall.
//
// Each file has its own cursor, keyed by the hash of its path like the parent's. Nothing is read
// retroactively: a session whose parent already had a cursor when its sub-agents were first looked
// at starts every then-existing file at its end, and records that instant (`unread_before`).

import { textHash } from "./hash.ts";
import { lastLineEnd, offsetAtTime, readTranscript, type ToolUse } from "./transcript.ts";

/** Bytes of sub-agent files one run reads per session; the rest is read by the next runs. */
export const SUBAGENT_BYTES_PER_RUN = 64 * 1024 * 1024;

/** A cursor of a file whose end could not be read when it had to be skipped: skip it later. */
const SKIP_PENDING = -1;

/** Since when a session's sub-agents are audited; kept beside the cursors. */
export interface SubagentMark {
  /** The instant the audited calls start at; null: from the start of the session. */
  since: string | null;
  /** Calls made before this instant were in files that are not read. */
  unread_before?: string;
  /** Set when `since` is `--audit-from`: calls before it are dropped, as for the parent. */
  cut?: boolean;
}

/** What an `audit_run` keeps about a session's sub-agents. */
export interface SubagentSummary {
  files: number;
  since: string | null;
  unread_before?: string;
  /** Bytes left for the next run; while non-zero the calls in them are not audited. */
  pending_bytes: number;
  tool_uses: number;
}

export interface SubagentRead {
  /** `file` is the hash of the sub-agent file's path (no path is ever stored). */
  toolUses: { tu: ToolUse; file: string }[];
  /** The new cursors of the files looked at. */
  cursors: Record<string, number>;
  /** Undefined: nothing to keep yet (look again as if for the first time). */
  mark: SubagentMark | undefined;
  summary: SubagentSummary;
  malformed: number;
  /** A directory or file could not be read: the session counts as `missing`. */
  unreadable: boolean;
}

export function subagentDirFor(transcript: string): string {
  return `${transcript.replace(/\.jsonl$/, "")}/subagents`;
}

async function listFiles(
  dir: string,
  root: boolean,
  out: { path: string; size: number }[],
): Promise<boolean> {
  let ok = true;
  try {
    for await (const e of Deno.readDir(dir)) {
      const path = `${dir}/${e.name}`;
      if (e.isDirectory) {
        ok = await listFiles(path, false, out) && ok;
        continue;
      }
      if (!e.isSymlink && !e.name.endsWith(".jsonl")) continue;
      try {
        const st = await Deno.stat(path);
        // a linked directory is not walked: say so instead of passing over what it holds
        if (st.isDirectory) ok = false;
        else if (e.name.endsWith(".jsonl")) out.push({ path, size: st.size });
      } catch {
        ok = false;
      }
    }
  } catch (e) {
    // no `subagents` directory: the session started no sub-agent
    if (!(root && e instanceof Deno.errors.NotFound)) ok = false;
  }
  return ok;
}

export async function readSubagents(o: {
  transcript: string;
  /** The parent transcript already had a cursor before this run. */
  parentAudited: boolean;
  mark: SubagentMark | undefined;
  cursors: Record<string, number>;
  from: string | undefined;
  now: string;
  limit?: number;
}): Promise<SubagentRead> {
  const files: { path: string; size: number }[] = [];
  let unreadable = !await listFiles(subagentDirFor(o.transcript), true, files);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const res: Omit<SubagentRead, "summary" | "unreadable"> = {
    toolUses: [],
    cursors: {},
    mark: o.mark,
    malformed: 0,
  };
  let pending = 0;
  // First look at a session audited before sub-agents were read: skip what exists.
  if (!o.mark && o.parentAudited) {
    let skipped = false;
    for (const f of files) {
      let end = SKIP_PENDING;
      try {
        end = await lastLineEnd(f.path);
      } catch {
        unreadable = true;
      }
      res.cursors[await textHash(f.path)] = end;
      skipped ||= f.size > 0;
    }
    // with a directory that could not be listed, the skip is done again next time
    if (!unreadable) {
      res.mark = { since: o.now, ...(skipped ? { unread_before: o.now } : {}) };
    }
  } else {
    let mark = o.mark ?? {
      since: o.from ?? null,
      ...(o.from !== undefined ? { cut: true } : {}),
    };
    let budget = o.limit ?? SUBAGENT_BYTES_PER_RUN;
    const cut = mark.cut && mark.since !== null ? Date.parse(mark.since) : undefined;
    for (const f of files) {
      const key = await textHash(f.path);
      const known = o.cursors[key];
      try {
        if (known === SKIP_PENDING) {
          res.cursors[key] = await lastLineEnd(f.path);
          mark = { ...mark, unread_before: o.now };
          continue;
        }
        const start = known ??
          (cut !== undefined ? await offsetAtTime(f.path, mark.since!) : 0);
        res.cursors[key] = start;
        if (start === f.size) continue;
        if (budget <= 0) {
          pending += Math.max(f.size - start, 0);
          continue;
        }
        const r = await readTranscript(f.path, start, { subagent: true, limit: budget });
        if (!r) {
          unreadable = true;
          continue;
        }
        res.cursors[key] = r.offset;
        budget -= r.offset - (r.restarted ? 0 : start);
        if (r.truncated) pending += Math.max(f.size - r.offset, 0);
        res.malformed += r.malformed;
        for (const tu of r.toolUses) {
          if (cut === undefined || Date.parse(tu.at) >= cut) res.toolUses.push({ tu, file: key });
        }
      } catch {
        unreadable = true;
      }
    }
    res.mark = mark;
  }
  return {
    ...res,
    unreadable,
    summary: {
      files: files.length,
      since: res.mark ? res.mark.since : o.now,
      ...(res.mark?.unread_before !== undefined ? { unread_before: res.mark.unread_before } : {}),
      pending_bytes: pending,
      tool_uses: res.toolUses.length,
    },
  };
}
