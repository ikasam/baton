// Claude Code transcript reader (L2). The shape was learned from real files by key names and
// types only; no message text is kept in this repository. What the reader relies on:
//
//   one JSON object per line, `type` in {user, assistant, attachment, queue-operation, ...}
//   assistant: `timestamp`, `message.content[]` blocks `{type:"tool_use", name, input}`;
//     a Bash call has `input.command` (string)
//   user: `timestamp`, `isSidechain`, `isMeta`, optional `origin.kind`, and `message.content`
//     * an array whose blocks are `tool_result`            -> a tool result (harness)
//     * a string (or an array of text blocks)               -> a typed or injected prompt
//     `origin.kind` is absent or "human" for a person; "task-notification", "peer" (an injected
//     cross-session message) and others for harness insertions. `isMeta: true` marks harness
//     context. Strings starting with a harness tag (<system-reminder>, <task-notification>,
//     <command-name>, <local-command-...>, ...) are harness insertions too, except a slash
//     command the person typed with arguments (`<command-name>` + `<command-args>`, origin human):
//     that is a human turn, kept as `/name args` (bt-rcq.40).
//   attachment `queued_command`: a prompt queued while the agent was busy, with
//     `attachment.prompt`, `attachment.commandMode`, optional `attachment.origin.kind`.

export interface ToolUse {
  at: string;
  tool: string;
  /** The `tool_use` block id: stable across replays of the same transcript line. */
  id?: string;
  /**
   * Deterministic position in the transcript: `<byte offset of the line>.<block index in it>`.
   * Identical on every read of the same file, so it identifies an id-less occurrence.
   */
  pos?: string;
  /** Bash command text; undefined for other tools. */
  command?: string;
}

export type TurnSource = "user" | "queued_command";

export interface UserTurn {
  at: string;
  text: string;
  source: TurnSource;
  /** null: a person typed it (or it cannot be told apart from that). Else why it is harness. */
  harness: string | null;
}

export interface ParsedLines {
  toolUses: ToolUse[];
  turns: UserTurn[];
  /** Complete lines that were not valid JSON objects. */
  malformed: number;
}

const HARNESS_TAGS = [
  "system-reminder",
  "task-notification",
  "command-name",
  "command-message",
  "command-args",
  "local-command-caveat",
  "local-command-stdout",
  "local-command-stderr",
  "user-prompt-submit-hook",
  "bash-input",
  "bash-stdout",
  "bash-stderr",
];
const TAG_RE = new RegExp(`^\\s*<(${HARNESS_TAGS.join("|")})>`);
/** The harness prints this when a turn is interrupted. */
const INTERRUPT_RE = /^\s*\[Request interrupted/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function contentText(
  content: unknown,
): { text: string; onlyToolResults: boolean } {
  if (typeof content === "string") return { text: content, onlyToolResults: false };
  if (!Array.isArray(content)) return { text: "", onlyToolResults: false };
  let onlyToolResults = content.length > 0;
  const parts: string[] = [];
  const counts = new Map<string, number>();
  for (const b of content) {
    if (isObj(b) && b.type === "tool_result") continue;
    onlyToolResults = false;
    if (isObj(b) && b.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (isObj(b) && (b.type === "image" || b.type === "document")) {
      counts.set(b.type, (counts.get(b.type) ?? 0) + 1);
    }
  }
  const text = parts.join("\n");
  // A message made only of non-text user blocks (image / document) is a person's turn. Its text
  // is a stable placeholder of block types and counts: never the bytes, and nothing is stored.
  if (text.trim() === "" && counts.size > 0) {
    const placeholder = [...counts].sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([t, n]) => `${t}x${n}`).join(",");
    return { text: `[non-text user content: ${placeholder}]`, onlyToolResults };
  }
  return { text, onlyToolResults };
}

const SLASH_NAME_RE = /<command-name>\s*([^<]*?)\s*<\/command-name>/;
const SLASH_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;

/**
 * A slash command the person typed with arguments (`/name args`) is a human turn, and it is how a
 * request may arrive (bt-rcq.40). Claude Code stores it as a user line whose string content opens
 * with `<command-message>` / `<command-name>` and carries `<command-args>`; the skill body it
 * expands to is a separate `isMeta` line (already harness). Returns the turn text `/name args`,
 * or null when the text is not such a command. A command without arguments (`/clear`, `/compact`)
 * says nothing the person asked for, so it stays harness.
 */
export function slashCommandText(text: string): string | null {
  if (!/^\s*<command-(message|name)>/.test(text)) return null;
  const name = SLASH_NAME_RE.exec(text)?.[1];
  const args = SLASH_ARGS_RE.exec(text)?.[1]?.trim();
  if (!name || !args) return null;
  return `${name.startsWith("/") ? name : `/${name}`} ${args}`;
}

/** Why a user line is not a person's turn, or null when it may be one. */
export function harnessReason(o: Obj, text: string, onlyToolResults: boolean): string | null {
  if (onlyToolResults) return "tool_result";
  if (o.isSidechain === true) return "sidechain";
  if (o.isMeta === true) return "meta";
  // the summary Claude Code writes in place of the conversation at a compaction: not the user's text
  if (o.isCompactSummary === true) return "compact_summary";
  const origin = isObj(o.origin) ? o.origin : undefined;
  const kind = origin && typeof origin.kind === "string" ? origin.kind : undefined;
  if (kind !== undefined && kind !== "human") return `origin:${kind}`;
  if (slashCommandText(text) !== null) return null;
  const m = TAG_RE.exec(text);
  if (m) return `tag:${m[1]}`;
  if (INTERRUPT_RE.test(text)) return "interrupt";
  if (text.trim() === "") return "empty";
  return null;
}

export interface ParseOptions {
  /**
   * The file is a sub-agent's (`<session>/subagents/*.jsonl`): take its tool calls and nothing
   * else. Its user lines are what the parent agent wrote, never a person's turn.
   */
  subagent?: boolean;
}

export function parseObject(o: Obj, out: ParsedLines, opts: ParseOptions = {}): void {
  const at = typeof o.timestamp === "string" ? o.timestamp : undefined;
  if (!at) return;
  const message = isObj(o.message) ? o.message : undefined;
  if (o.type === "assistant" && message && Array.isArray(message.content)) {
    // a sidechain line is read only from the sub-agent's own file (readTranscript `subagent`)
    if (o.isSidechain === true && !opts.subagent) return;
    for (const b of message.content) {
      if (!isObj(b) || b.type !== "tool_use" || typeof b.name !== "string") continue;
      const input = isObj(b.input) ? b.input : {};
      const tu: ToolUse = { at, tool: b.name };
      if (typeof b.id === "string" && b.id !== "") tu.id = b.id;
      if (b.name === "Bash" && typeof input.command === "string") tu.command = input.command;
      out.toolUses.push(tu);
    }
  } else if (opts.subagent) {
    return;
  } else if (o.type === "user" && message) {
    const { text: raw, onlyToolResults } = contentText(message.content);
    const harness = harnessReason(o, raw, onlyToolResults);
    // A typed slash command is kept as `/name args`, not as its tag markup.
    const text = harness === null ? (slashCommandText(raw) ?? raw) : raw;
    out.turns.push({ at, text, source: "user", harness });
  } else if (o.type === "attachment" && isObj(o.attachment)) {
    const a = o.attachment;
    if (a.type === "queued_command" && typeof a.prompt === "string") {
      // The same prompt later appears as a user line as well: the audit dedupes by text hash.
      const synthetic: Obj = { isMeta: a.isMeta, origin: a.origin };
      out.turns.push({
        at,
        text: a.prompt,
        source: "queued_command",
        harness: harnessReason(synthetic, a.prompt, false) ??
          (a.commandMode === undefined || a.commandMode === "prompt"
            ? null
            : `mode:${String(a.commandMode)}`),
      });
    }
  }
}

/** Parse complete JSONL lines. */
export function parseLines(
  lines: string[],
  lineOffsets?: number[],
  opts: ParseOptions = {},
): ParsedLines {
  const out: ParsedLines = { toolUses: [], turns: [], malformed: 0 };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (line.trim() === "") continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      out.malformed++;
      continue;
    }
    if (!isObj(o)) {
      out.malformed++;
      continue;
    }
    const before = out.toolUses.length;
    parseObject(o, out, opts);
    const off = lineOffsets?.[li];
    if (off !== undefined) {
      for (let i = before; i < out.toolUses.length; i++) {
        out.toolUses[i].pos = `${off}.${i - before}`;
      }
    }
  }
  return out;
}

export interface ReadResult extends ParsedLines {
  /** Byte offset after the last consumed line; resume from here. */
  offset: number;
  /** The file got shorter than the cursor, so it was read again from the start. */
  restarted: boolean;
  /** `limit` stopped the read before the end of the file. */
  truncated: boolean;
}

export interface ReadOptions extends ParseOptions {
  /** Read about this many bytes (always at least one whole line). Default: to the end. */
  limit?: number;
}

/** The bytes from `offset`, at least one line of them, and whether the file goes on. */
async function readFrom(
  path: string,
  offset: number,
  limit: number | undefined,
): Promise<{ tail: Uint8Array; offset: number; restarted: boolean; truncated: boolean }> {
  if (limit === undefined) {
    const bytes = await Deno.readFile(path);
    const restarted = offset > bytes.length;
    const at = restarted ? 0 : offset;
    return { tail: bytes.subarray(at), offset: at, restarted, truncated: false };
  }
  const f = await Deno.open(path, { read: true });
  try {
    const size = (await f.stat()).size;
    const restarted = offset > size;
    const at = restarted ? 0 : offset;
    await f.seek(at, Deno.SeekMode.Start);
    let want = Math.max(Math.min(limit, size - at), 0);
    let buf = new Uint8Array(want);
    let got = 0;
    for (;;) {
      while (got < want) {
        const n = await f.read(buf.subarray(got, want));
        if (n === null) break;
        got += n;
      }
      // a line longer than the limit is read whole, or the cursor would never move past it
      if (got < want || at + got >= size || buf.subarray(0, got).includes(0x0a)) break;
      want = Math.min(want * 2 + 1, size - at);
      const more = new Uint8Array(want);
      more.set(buf);
      buf = more;
    }
    return { tail: buf.subarray(0, got), offset: at, restarted, truncated: at + got < size };
  } finally {
    f.close();
  }
}

/**
 * Read the lines after `offset`. A last line without "\n" is a write in progress: it is left for
 * the next call, unless it already parses as a complete JSON object.
 */
export async function readTranscript(
  path: string,
  offset: number,
  opts: ReadOptions = {},
): Promise<ReadResult | null> {
  let read;
  try {
    read = await readFrom(path, offset, opts.limit);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
  const { tail, restarted, truncated } = read;
  offset = read.offset;
  const dec = new TextDecoder();
  const lastNl = tail.lastIndexOf(0x0a);
  let consumed = lastNl + 1;
  const lines = lastNl >= 0 ? dec.decode(tail.subarray(0, lastNl)).split("\n") : [];
  const frag = truncated ? "" : dec.decode(tail.subarray(consumed));
  if (frag.trim() !== "") {
    try {
      if (isObj(JSON.parse(frag))) {
        lines.push(frag);
        consumed = tail.length;
      }
    } catch { /* a torn line: wait for the rest */ }
  }
  const enc = new TextEncoder();
  const lineOffsets: number[] = [];
  let at = offset;
  for (const l of lines) {
    lineOffsets.push(at);
    at += enc.encode(l).length + 1;
  }
  return {
    ...parseLines(lines, lineOffsets, opts),
    offset: offset + consumed,
    restarted,
    truncated,
  };
}

/** Byte offset after the last "\n" of the file (0 when it has none), read from its end. */
export async function lastLineEnd(path: string): Promise<number> {
  const f = await Deno.open(path, { read: true });
  try {
    let end = (await f.stat()).size;
    const buf = new Uint8Array(64 * 1024);
    while (end > 0) {
      const start = Math.max(end - buf.length, 0);
      await f.seek(start, Deno.SeekMode.Start);
      let got = 0;
      while (got < end - start) {
        const n = await f.read(buf.subarray(got, end - start));
        if (n === null) break;
        got += n;
      }
      const nl = buf.subarray(0, got).lastIndexOf(0x0a);
      if (nl >= 0) return start + nl + 1;
      end = start;
    }
    return 0;
  } finally {
    f.close();
  }
}

/**
 * Where a session's transcript is. L6 has no field for the harness session id yet, so the
 * `CLAUDE_SESSION_ID` entry of the session's env is used when present, else the L6 id.
 */
export function transcriptPathFor(
  rec: { id: string; cwd: string; env: Record<string, string> },
  configDir: string,
): string {
  return claudeTranscriptPath(configDir, rec.cwd, rec.env["CLAUDE_SESSION_ID"] ?? rec.id);
}

/** `<configDir>/projects/<cwd with every non-alphanumeric replaced by "-">/<id>.jsonl` */
export function claudeTranscriptPath(configDir: string, cwd: string, id: string): string {
  return `${configDir}/projects/${cwd.replace(/[^A-Za-z0-9]/g, "-")}/${id}.jsonl`;
}

/**
 * Byte offset of the first line whose `timestamp` is at or after `from` (the file's end when none
 * is): where a session's first audit starts when `--audit-from` is given (bt-rcq.54).
 */
export async function offsetAtTime(path: string, from: string): Promise<number> {
  let bytes: Uint8Array;
  try {
    bytes = await Deno.readFile(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return 0;
    throw e;
  }
  const limit = Date.parse(from);
  const dec = new TextDecoder();
  let at = 0;
  while (at < bytes.length) {
    let end = bytes.indexOf(0x0a, at);
    const last = end < 0;
    if (last) end = bytes.length;
    try {
      const o = JSON.parse(dec.decode(bytes.subarray(at, end)));
      if (typeof o?.timestamp === "string" && Date.parse(o.timestamp) >= limit) return at;
    } catch {
      // A torn last line is still being written: start there, so the reader waits for the rest.
      if (last) return at;
    }
    at = end + 1;
  }
  return bytes.length;
}
