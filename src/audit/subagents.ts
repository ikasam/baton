// The sub-agents of a session (L2). Claude Code writes each one to its own file,
// `<transcript without .jsonl>/subagents/**/*.jsonl`. The audit takes their tool calls as the
// parent session's; their user lines are never a person's turn. They are NOT read for the start of
// an action (`firstActivityAfter` reads the parent only): an unrelated sub-agent must not end a
// stall.
//
// Each file has its own cursor, keyed by the hash of its path like the parent's. Nothing is read
// retroactively: calls made before the session's `since` are dropped. A session whose parent already
// had a cursor when its sub-agents were first looked at gets that instant as `since`, its
// then-existing files are not read, and the instant is recorded as `unread_before`.

import { textHash } from "./hash.ts";
import { lastLineEnd, readTranscript, type ToolUse } from "./transcript.ts";

/** Bytes of sub-agent files one run reads per session; the rest is read by the next runs. */
export const SUBAGENT_BYTES_PER_RUN = 64 * 1024 * 1024;

/** Since when a session's sub-agents are audited; kept beside the cursors. */
export interface SubagentMark {
  /** Calls made before this instant are dropped; null: audited from the start of the session. */
  since: string | null;
  /** Calls made before this instant may never have been read. */
  unread_before?: string;
  /** Files with a part still to be read: one that disappears leaves that part unread. */
  behind?: string[];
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
  mark: SubagentMark;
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
  clock: () => Date;
  limit?: number;
}): Promise<SubagentRead> {
  const files: { path: string; size: number }[] = [];
  let unreadable = !await listFiles(subagentDirFor(o.transcript), true, files);
  const listed = !unreadable;
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const toolUses: SubagentRead["toolUses"] = [];
  const cursors: Record<string, number> = {};
  let malformed = 0;
  let pending = 0;
  let mark: SubagentMark;
  // First look at a session audited before sub-agents were read: skip what exists.
  if (!o.mark && o.parentAudited) {
    let skipped = !listed;
    for (const f of files) {
      try {
        cursors[await textHash(f.path)] = await lastLineEnd(f.path);
      } catch {
        unreadable = true; // no cursor: read later, its old calls dropped by `since`
      }
      skipped ||= f.size > 0;
    }
    // taken after the files' ends, so no skipped call is later than it
    const now = o.clock().toISOString();
    mark = { since: now, ...(skipped ? { unread_before: now } : {}) };
  } else {
    mark = o.mark ?? { since: o.from ?? null };
    let budget = o.limit ?? SUBAGENT_BYTES_PER_RUN;
    const cut = mark.since === null ? undefined : Date.parse(mark.since);
    const seen = new Set<string>();
    const behind: string[] = [];
    let lost = false;
    for (const f of files) {
      const key = await textHash(f.path);
      seen.add(key);
      const start = o.cursors[key] ?? 0;
      cursors[key] = start;
      // a file with a part still to be read that shrank to the cursor or under it lost that part
      if (mark.behind?.includes(key) && f.size <= start) lost = true;
      if (start === f.size) continue;
      // a shorter file was rewritten: all of it is to be read
      const left = start > f.size ? f.size : f.size - start;
      if (budget <= 0) {
        pending += left;
        behind.push(key);
        continue;
      }
      try {
        const r = await readTranscript(f.path, start, { subagent: true, limit: budget });
        if (!r) throw new Deno.errors.NotFound(f.path);
        cursors[key] = r.offset;
        budget -= r.offset - (r.restarted ? 0 : start);
        // the budget's cut or a line still being written: either way not yet audited
        // `truncated` also covers a file that grew after it was listed
        if (r.truncated || f.size > r.offset) {
          pending += Math.max(f.size - r.offset, 1);
          behind.push(key);
        }
        malformed += r.malformed;
        for (const tu of r.toolUses) {
          if (cut === undefined || Date.parse(tu.at) >= cut) toolUses.push({ tu, file: key });
        }
      } catch {
        unreadable = true;
        behind.push(key);
      }
    }
    const gone = (mark.behind ?? []).filter((k) => !seen.has(k));
    // with a directory that could not be listed, an unlisted file is not known to be gone
    if (!listed) behind.push(...gone);
    mark = {
      since: mark.since,
      ...(lost || (gone.length && listed)
        ? { unread_before: o.clock().toISOString() }
        : mark.unread_before !== undefined
        ? { unread_before: mark.unread_before }
        : {}),
      ...(behind.length ? { behind } : {}),
    };
  }
  return {
    toolUses,
    cursors,
    mark,
    malformed,
    unreadable,
    summary: {
      files: files.length,
      since: mark.since,
      ...(mark.unread_before !== undefined ? { unread_before: mark.unread_before } : {}),
      pending_bytes: pending,
      tool_uses: toolUses.length,
    },
  };
}
