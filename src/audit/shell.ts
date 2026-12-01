// Shell text reader for the audit classifier: splits a Bash command into command segments of
// words, collects the bodies of command substitutions, and peels keywords and wrapper programs
// off the head of a segment. It never decides what a command does (classify.ts does); what it
// cannot read it reports (`unparsed`, `unparsed` peel), and the caller counts that `unclassified`.

import { type FlagSpec, flagStep } from "./flags.ts";

/**
 * `$((...))` starting at `i`: the index just after its closing `))`, or -1 when the text there is
 * not an arithmetic expansion (`$( (a) | (b) )` is a command substitution).
 */
export function arithEnd(s: string, i: number): number {
  if (!s.startsWith("$((", i)) return -1;
  const inner = scanParen(s, i + 3);
  return inner.ok && s[inner.end + 1] === ")" ? inner.end + 2 : -1;
}

/**
 * Whether an arithmetic expression contains anything but digits, operators and whitespace (hex
 * literals aside): a variable name, `$`, or a backtick. The shell evaluates variable values as
 * expressions again, so such an expression can run array-subscript substitutions.
 */
export function arithNamesVariable(expr: string): boolean {
  return /[A-Za-z_$`\\'"]/.test(expr.replace(/\b0[xX][0-9a-fA-F]+\b/g, "0"));
}

/**
 * Whether a `${...}` body evaluates something the reader cannot see: a subscript (`${v[a]}`), an
 * indirection (`${!n}`), an offset or length (`${v:a:b}`) naming a variable or holding `$`/backtick
 * is evaluated arithmetically, and `${v@P}` expands the value as a prompt string; either can run
 * `$(...)` stored in a variable value. Numeric subscripts/offsets, `${x}` and `${x:-literal}` are fine.
 */
export function braceEvaluates(body: string): boolean {
  const m = /^(!?)#?([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])/.exec(body);
  if (!m) return false;
  let rest = body.slice(m[0].length);
  let listing = false; // `[@]`/`[*]` subscript
  if (rest.startsWith("[")) {
    let depth = 0;
    let end = -1;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "[") depth++;
      else if (rest[i] === "]" && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) return true;
    const expr = rest.slice(1, end).trim();
    listing = expr === "@" || expr === "*";
    if (!listing && arithNamesVariable(expr)) return true;
    rest = rest.slice(end + 1);
  }
  if (m[1] === "!" && !listing && rest !== "*" && rest !== "@") return true; // `${!name}`
  if (/^@[A-Za-z]/.test(rest)) return true; // `${v@P}`
  if (rest.startsWith(":") && !/^:[-=+?]/.test(rest)) return arithNamesVariable(rest.slice(1));
  return false;
}

/** `from` is the index just after `${`. */
function scanBrace(src: string, from: number): Scan {
  let depth = 1;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") i++;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return { body: src.slice(from, i), end: i, ok: true };
  }
  return { body: src.slice(from), end: src.length, ok: false };
}

/** The end of a `$'...'` string starting at `i` (index of the closing quote), or -1. */
function ansiEnd(s: string, i: number): number {
  for (let j = i + 2; j < s.length; j++) {
    if (s[j] === "\\") j++;
    else if (s[j] === "'") return j;
  }
  return -1;
}

interface Pending {
  delim: string;
  dash: boolean;
  quoted: boolean;
}

/**
 * Replace heredoc operators and bodies by a marker so body lines are not read as commands. The
 * rest of the operator's line stays command text. The scan follows the shell's lexical context: a
 * `<<` in a comment, in quotes, in `$((...))`/`${...}`, or the `<<<` here-string is not a heredoc.
 * A heredoc it cannot read (no delimiter, no terminator line) sets `odd` and leaves its lines as
 * command text; the caller then counts the command `unclassified`. Bodies of heredocs whose
 * delimiter is unquoted are returned apart: the shell expands `$(...)` and backticks in them, so
 * the caller must inspect those; a quoted delimiter (`'EOF'`, `"EOF"`, `\EOF`) makes it inert.
 */
export function stripHeredocs(cmd: string): { src: string; live: string[]; odd: boolean } {
  const n = cmd.length;
  const out: string[] = [];
  const live: string[] = [];
  const stack: ("dq" | "sub" | "bt")[] = [];
  const depth: number[] = []; // open parentheses inside each "sub" frame
  let pending: Pending[] = [];
  let odd = false;
  let i = 0;
  while (i < n) {
    const c = cmd[i];
    const top = stack[stack.length - 1];
    if (c === "\\") {
      out.push(cmd.slice(i, i + 2));
      i += 2;
      continue;
    }
    if (c === "$") {
      const a = arithEnd(cmd, i);
      if (a >= 0) {
        out.push(cmd.slice(i, a));
        i = a;
        continue;
      }
      if (cmd[i + 1] === "(") {
        stack.push("sub");
        depth.push(0);
        out.push("$(");
        i += 2;
        continue;
      }
      if (cmd[i + 1] === "{") {
        const e = scanBrace(cmd, i + 2);
        if (!e.ok) odd = true;
        out.push(cmd.slice(i, e.end + 1));
        i = e.end + 1;
        continue;
      }
      if (cmd[i + 1] === "'" && top !== "dq") {
        const e = ansiEnd(cmd, i);
        if (e < 0) odd = true;
        out.push(cmd.slice(i, e < 0 ? n : e + 1));
        i = e < 0 ? n : e + 1;
        continue;
      }
    }
    if (c === "`") {
      if (top === "bt") stack.pop();
      else stack.push("bt");
      out.push(c);
      i++;
      continue;
    }
    if (top === "dq") {
      if (c === '"') stack.pop();
      out.push(c);
      i++;
      continue;
    }
    // code context: the top level, `$(...)` or backticks
    if (c === "'") {
      const e = cmd.indexOf("'", i + 1);
      if (e < 0) odd = true;
      out.push(cmd.slice(i, e < 0 ? n : e + 1));
      i = e < 0 ? n : e + 1;
    } else if (c === '"') {
      stack.push("dq");
      out.push(c);
      i++;
    } else if (c === "(" && top === "sub") {
      depth[depth.length - 1]++;
      out.push(c);
      i++;
    } else if (c === ")" && top === "sub") {
      if (depth[depth.length - 1] === 0) {
        stack.pop();
        depth.pop();
      } else depth[depth.length - 1]--;
      out.push(c);
      i++;
    } else if (c === "#" && (i === 0 || /[\s;&|()]/.test(cmd[i - 1]))) {
      let e = cmd.indexOf("\n", i);
      if (e < 0) e = n;
      out.push(cmd.slice(i, e));
      i = e;
    } else if (c === "<" && cmd[i + 1] === "<" && cmd[i + 2] === "<") {
      out.push("<<<");
      i += 3;
    } else if (c === "<" && cmd[i + 1] === "<") {
      let j = i + 2;
      const dash = cmd[j] === "-";
      if (dash) j++;
      while (cmd[j] === " " || cmd[j] === "\t") j++;
      const start = j;
      let delim = "";
      let quoted = false;
      for (; j < n && !/[\s<>|&;()]/.test(cmd[j]); j++) {
        const d = cmd[j];
        if (d === "\\") {
          quoted = true;
          if (j + 1 < n) delim += cmd[++j];
        } else if (d === "'" || d === '"') {
          quoted = true;
          const e = cmd.indexOf(d, j + 1);
          if (e < 0) {
            odd = true;
            j = n;
            break;
          }
          delim += cmd.slice(j + 1, e);
          j = e;
        } else delim += d;
      }
      if (delim === "" || j <= start) {
        odd = true; // `<<` with no readable delimiter
        out.push("<<");
        i += 2;
      } else {
        pending.push({ delim, dash, quoted });
        const last = out.length ? out[out.length - 1].slice(-1) : "";
        if (last !== "" && !/[\s\d]/.test(last)) out.push(" "); // `git push<<EOF`: keep the words apart
        out.push("<HEREDOC"); // not `<<`: the marker must not read as a heredoc again
        i = j;
      }
    } else if (c === "\n") {
      out.push(c);
      i++;
      if (pending.length) {
        const bodyStart = i;
        let lost = false;
        for (const p of pending) {
          const body: string[] = [];
          let found = false;
          while (i < n) {
            let e = cmd.indexOf("\n", i);
            if (e < 0) e = n;
            const line = cmd.slice(i, e);
            i = Math.min(e + 1, n);
            if ((p.dash ? line.replace(/^\t+/, "") : line) === p.delim) {
              found = true;
              break;
            }
            body.push(line);
          }
          if (!found) {
            lost = true;
            break;
          }
          if (!p.quoted) live.push(body.join("\n"));
        }
        if (lost) {
          odd = true; // no terminator line: its lines stay command text
          out.push(cmd.slice(bodyStart));
          i = n;
        }
        pending = [];
      }
    } else {
      out.push(c);
      i++;
    }
  }
  if (pending.length || stack.length) odd = true;
  return { src: out.join(""), live, odd };
}

/** Quoting of one character of a word: unquoted, single-quoted, double-quoted, backslash-escaped. */
export type Quote = "u" | "s" | "d" | "e";

/**
 * A substitution the reading shell expands (`$(...)`, backticks, `<(...)`/`>(...)`). Only
 * substitutions outside single quotes and not escaped are ever recorded: those run in the shell
 * that reads the text. Which shell that is follows from position alone: a substitution whose
 * `from..to` range lies inside a word belongs to the shell that expands that word, so inside a
 * `-c` payload word it is the OUTER shell's (and is removed from the payload); a substitution the
 * tokenizer did not record (single-quoted or escaped in the word) is the inner shell's.
 */
export interface SubRef {
  body: string;
  /** Offsets of the whole span (`$(` .. `)`) in `Tokens.src`, end exclusive. */
  start: number;
  end: number;
  /** The span's range in the owning word's `text`; -1 when it is not part of a word. */
  from: number;
  to: number;
}

/** A word with its lexical provenance. */
export interface Tok {
  /** The word with quotes and escapes removed. */
  text: string;
  /** One `Quote` letter per character of `text`. */
  q: string;
  /** Offsets of the word in `Tokens.src`, end exclusive. */
  start: number;
  end: number;
  /** Substitutions inside the word (ranges in `text`). */
  subs: SubRef[];
  /** Set when the word starts with (or, after an fd number, carries) an unquoted redirection operator at `text[at]`. */
  redir?: { op: string; at: number };
}

/** Overall quoting of a word: one kind for all its characters, or `mixed`. */
export function quoting(t: Tok): "unquoted" | "single" | "double" | "escaped" | "mixed" | "empty" {
  if (t.q === "") return "empty";
  const kinds = new Set(t.q);
  if (kinds.size > 1) return "mixed";
  return ({ u: "unquoted", s: "single", d: "double", e: "escaped" } as const)[t.q[0] as Quote];
}

export interface Tokens {
  segs: string[][];
  /** The same words with quoting and source offsets. */
  toks: Tok[][];
  /** The text the offsets index: the command with heredoc bodies replaced by a marker. */
  src: string;
  /** Bodies of `$(...)`, backticks and `<(...)`/`>(...)` outside single quotes (also inside "..."). */
  subs: string[];
  /** The same substitutions with positions. */
  subRefs: SubRef[];
  /** Left over: an unterminated quote, bracket or substitution, or a stray parenthesis. */
  unparsed: boolean;
}

/** Shell keywords that may head a segment and are not commands. */
export const KEYWORDS = new Set([
  "do",
  "then",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "!",
  "{",
  "}",
  "done",
  "fi",
  "esac",
]);

interface Scan {
  body: string;
  /** Index of the closing character (src.length when there is none). */
  end: number;
  ok: boolean;
}

/** `from` is the index just after an opening `(`. */
export function scanParen(src: string, from: number): Scan {
  let depth = 1;
  let q: string | null = null;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (q === "'") {
      if (c === "'") q = null;
      continue;
    }
    if (q === '"') {
      if (c === "\\") i++;
      else if (c === '"') q = null;
      continue;
    }
    if (c === "\\") {
      i++;
    } else if (c === "'" || c === '"') {
      q = c;
    } else if (c === "(") {
      depth++;
    } else if (c === ")" && --depth === 0) {
      return { body: src.slice(from, i), end: i, ok: true };
    }
  }
  return { body: src.slice(from), end: src.length, ok: false };
}

/** `from` is the index just after an opening backtick. */
export function scanBacktick(src: string, from: number): Scan {
  for (let i = from; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "`") return { body: src.slice(from, i), end: i, ok: true };
  }
  return { body: src.slice(from), end: src.length, ok: false };
}

/**
 * Split into command segments (on && || ; | & and newlines outside quotes) of words. Every word
 * keeps its lexical provenance (`Tok`): the quoting of each character, its source offsets and the
 * substitutions inside it. Redirection operators are cut out of words wherever they stand
 * unquoted (`ok>out`, `2>err`, `&>f`), so later checks never have to guess from bare text.
 */
export function tokenizeFull(command: string): Tokens {
  const { src, live, odd } = stripHeredocs(command);
  const toks: Tok[][] = [];
  const subs: string[] = [];
  const subRefs: SubRef[] = [];
  let unparsed = odd;
  let words: Tok[] = [];
  let cur = "";
  let curQ = "";
  let has = false;
  let curStart = 0;
  let curSubs: SubRef[] = [];
  let curRedir: Tok["redir"];
  let quote: "'" | '"' | null = null;
  let group = 0; // open `( ... )` subshell groups
  const add = (s: string, q: Quote, at: number) => {
    if (!has) {
      has = true;
      curStart = at;
    }
    cur += s;
    curQ += q.repeat(s.length);
  };
  const mark = (at: number) => {
    if (!has) {
      has = true;
      curStart = at;
    }
  };
  const endWord = (at: number) => {
    if (has) {
      words.push({
        text: cur,
        q: curQ,
        start: curStart,
        end: at,
        subs: curSubs,
        redir: curRedir,
      });
    }
    cur = "";
    curQ = "";
    has = false;
    curSubs = [];
    curRedir = undefined;
  };
  const endSeg = (at: number) => {
    endWord(at);
    if (words.length) toks.push(words);
    words = [];
  };
  // A substitution that is part of the current word (`$(...)`, backticks).
  const sub = (s: Scan, start: number, q: Quote) => {
    const from = cur.length;
    add(src.slice(start, s.end + 1), q, start);
    const ref = {
      body: s.body,
      start,
      end: Math.min(s.end + 1, src.length),
      from,
      to: cur.length,
    };
    subs.push(s.body);
    subRefs.push(ref);
    curSubs.push(ref);
    if (!s.ok) unparsed = true;
  };
  // `$(...)` and backticks inside text the shell expands (an arithmetic or `${...}` body, an
  // unquoted heredoc body) run too. `base` is the body's offset in `src` and `textBase` its offset
  // in the current word's text (-1 when it is not part of a word).
  const takeExpansions = (body: string, base: number, textBase: number) => {
    for (let i = 0; i < body.length; i++) {
      let s: Scan | undefined;
      if (body[i] === "\\") i++;
      else if (body[i] === "$" && body[i + 1] === "(") s = scanParen(body, i + 2);
      else if (body[i] === "`") s = scanBacktick(body, i + 1);
      if (!s) continue;
      const len = Math.min(s.end + 1, body.length) - i;
      const ref = {
        body: s.body,
        start: base < 0 ? -1 : base + i,
        end: base < 0 ? -1 : base + i + len,
        from: textBase < 0 ? -1 : textBase + i,
        to: textBase < 0 ? -1 : textBase + i + len,
      };
      subs.push(s.body);
      subRefs.push(ref);
      if (textBase >= 0) curSubs.push(ref);
      if (!s.ok) unparsed = true;
      i = s.end;
    }
  };
  // `$((..))` and `${..}` are kept whole in the word; returns the last index used, or -1.
  const expansion = (i: number, q: Quote): number => {
    const a = arithEnd(src, i);
    if (a >= 0) {
      const tb = cur.length;
      add(src.slice(i, a), q, i);
      // The shell evaluates variable values in the expression recursively, running `$(...)`
      // inside array subscripts: an expression that names a variable cannot be read.
      if (arithNamesVariable(src.slice(i + 3, a - 2))) unparsed = true;
      takeExpansions(src.slice(i + 3, a - 2), i + 3, tb + 3);
      return a - 1;
    }
    if (src[i + 1] === "{") {
      const s = scanBrace(src, i + 2);
      if (!s.ok || braceEvaluates(s.body)) unparsed = true;
      const tb = cur.length;
      add(src.slice(i, s.end + 1), q, i);
      takeExpansions(s.body, i + 2, tb + 2);
      return s.end;
    }
    return -1;
  };
  let ex = -1;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else add(c, "s", i);
      continue;
    }
    if (quote === '"') {
      if (c === "\\" && src[i + 1] === "\n") {
        i++; // a line continuation is removed
      } else if (c === "\\" && i + 1 < src.length) {
        add(src[i + 1], "e", i);
        i++;
      } else if (c === '"') {
        quote = null;
      } else if (c === "$" && (ex = expansion(i, "d")) >= 0) {
        i = ex;
      } else if (c === "$" && src[i + 1] === "[") {
        unparsed = true; // `$[...]` is a legacy arithmetic expansion
        add(c, "d", i);
      } else if (c === "$" && src[i + 1] === "(") {
        const s = scanParen(src, i + 2);
        sub(s, i, "d");
        i = s.end;
      } else if (c === "`") {
        const s = scanBacktick(src, i + 1);
        sub(s, i, "d");
        i = s.end;
      } else add(c, "d", i);
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      mark(i);
    } else if (c === "\\" && src[i + 1] === "\n") {
      i++; // a line continuation is removed: no character, no word break
    } else if (c === "\\" && i + 1 < src.length) {
      add(src[i + 1], "e", i);
      i++;
    } else if (c === "$" && (ex = expansion(i, "u")) >= 0) {
      i = ex;
    } else if (c === "$" && src[i + 1] === "'") {
      // `$'...'` (escapes not decoded here): not read, so the command is unclassified
      const e = ansiEnd(src, i);
      add(src.slice(i + 2, e < 0 ? src.length : e), "s", i);
      mark(i);
      unparsed = true;
      i = e < 0 ? src.length : e;
    } else if (c === "$" && (src[i + 1] === '"' || src[i + 1] === "[")) {
      unparsed = true; // `$"..."` and `$[...]`: forms this reader does not follow
      add(c, "u", i);
    } else if (c === "$" && src[i + 1] === "(") {
      const s = scanParen(src, i + 2);
      sub(s, i, "u");
      i = s.end;
    } else if (c === "`") {
      const s = scanBacktick(src, i + 1);
      sub(s, i, "u");
      i = s.end;
    } else if ((c === "<" || c === ">") && src[i + 1] === "(") {
      endWord(i);
      const s = scanParen(src, i + 2); // process substitution
      subs.push(s.body);
      subRefs.push({
        body: s.body,
        start: i,
        end: Math.min(s.end + 1, src.length),
        from: -1,
        to: -1,
      });
      if (!s.ok) unparsed = true;
      i = s.end;
    } else if (c === "<" || c === ">" || (c === "&" && src[i + 1] === ">")) {
      // A redirection operator, whether or not spaces surround it. A word made only of unquoted
      // digits right before `<`/`>` is its file descriptor; otherwise the operator starts a word.
      const fd = c !== "&" && /^[0-9]+$/.test(cur) && /^u+$/.test(curQ);
      if (!fd) endWord(i);
      const at = (n: string) => src.startsWith(n, i);
      const op = c === "&"
        ? (at("&>>") ? "&>>" : "&>")
        : c === ">"
        ? (at(">>") ? ">>" : at(">&") ? ">&" : at(">|") ? ">|" : ">")
        : (at("<<<") ? "<<<" : at("<<") ? "<<" : at("<>") ? "<>" : at("<&") ? "<&" : "<");
      mark(i);
      curRedir = { op, at: cur.length };
      add(op, "u", i);
      i += op.length - 1;
    } else if (c === "#" && !has) {
      while (i + 1 < src.length && src[i + 1] !== "\n") i++;
    } else if (c === ";" || c === "|" || c === "&" || c === "\n") {
      if (c !== "\n" && src[i + 1] === c) i++;
      endSeg(i);
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord(i);
    } else if (c === "(") {
      // A subshell starts a command; anywhere else (`f()`, `case x in a)`) it is not readable.
      if (!has && words.every((w) => KEYWORDS.has(w.text))) {
        group++;
        // `((...))` evaluates variable values recursively (subscript substitutions run): an
        // expression naming a variable is not readable here.
        if (src[i + 1] === "(" && arithNamesVariable(scanParen(src, i + 1).body)) unparsed = true;
      } else unparsed = true;
      endWord(i);
    } else if (c === ")") {
      if (group > 0) {
        group--;
        endSeg(i);
      } else {
        unparsed = true;
        endWord(i);
      }
    } else {
      add(c, "u", i);
    }
  }
  if (quote !== null || group > 0) unparsed = true;
  endSeg(src.length);
  // An unquoted heredoc body is expanded by the shell: its `$(...)` and backticks run.
  for (const body of live) takeExpansions(body, -1, -1);
  return { segs: toks.map((s) => s.map((t) => t.text)), toks, src, subs, subRefs, unparsed };
}

export function tokenize(command: string): string[][] {
  return tokenizeFull(command).segs;
}

/** The words that are not redirections: operator words and their targets are dropped. */
export function dropRedirections(words: Tok[]): Tok[] {
  const out: Tok[] = [];
  for (let i = 0; i < words.length; i++) {
    const r = words[i].redir;
    if (!r) {
      out.push(words[i]);
      continue;
    }
    if (words[i].text.length === r.at + r.op.length) i++; // the target is the next word
  }
  return out;
}

// ---- wrappers ----------------------------------------------------------------

interface WrapperSpec {
  /**
   * The wrapper's own options. A flag outside it makes the wrapper itself `unclassified`; a flag
   * that writes a file (`time -o FILE`, `-a`) makes it `state_changing` (the payload is
   * classified on its own either way).
   */
  flags: FlagSpec;
  /** Positional words that follow the options (`timeout DURATION`). */
  positional?: number;
}
const WRAPPERS: Record<string, WrapperSpec> = {
  nohup: { flags: {} },
  setsid: { flags: { s: "cfw", l: "ctty fork wait" } },
  command: { flags: { s: "p" } },
  builtin: { flags: {} },
  exec: { flags: { s: "cl", v: "a" } },
  // GNU time: -o/--output FILE and -a/--append write a file of the wrapper's own. `-f FORMAT` is a
  // format, not a file. (BSD: -l -h -p.)
  time: {
    flags: {
      s: "pvlhVq",
      v: "f",
      w: "o",
      wn: "a",
      l: "portability verbose quiet",
      lv: "format",
      lw: "output",
      lwn: "append",
    },
  },
  nice: { flags: { v: "n", num: true, lv: "adjustment" } },
  ionice: {
    flags: {
      s: "t",
      v: "cnpPug",
      l: "ignore",
      lv: "class classdata pid pgid uid",
    },
  },
  // sudo/doas/su are not wrappers: their payload is unclassified (see OPAQUE in classify.ts).
  env: {
    flags: {
      s: "i0v",
      v: "uCP",
      l: "ignore-environment null debug",
      lv: "unset chdir argv0",
    },
  },
  timeout: {
    flags: {
      s: "v",
      v: "sk",
      l: "foreground preserve-status verbose",
      lv: "signal kill-after",
    },
    positional: 1,
  },
  // stdbuf -i/-o/-e take a buffering MODE, not a file
  stdbuf: { flags: { v: "ioe", lv: "input output error" } },
};

const basename = (w: string) => w.split("/").pop() ?? "";

export interface Peeled {
  /** Starts at the program that really runs (empty when nothing runs). */
  words: string[];
  /** A wrapper whose payload cannot be read here (`env -S`). */
  unparsed: boolean;
  /**
   * Set when a wrapper was peeled and NO payload command remains (`ionice -c 3 -p 1234`,
   * `timeout 5`, `nice`): the wrapper invocation itself is what runs and must be classified, never
   * dropped. `lookup` marks `command -v`/`-V` (nothing runs); `targets` marks a form that acts on
   * an already running process (`-p`/`--pid`/`-P`/`-u`/`-g`).
   */
  bare?: { words: string[]; lookup: boolean; targets: boolean };
  /**
   * What the peeled wrappers do on their own, apart from the payload: `time -o FILE` writes a file
   * (`state_changing`), an option the wrapper's allowlist does not know is `unclassified`. The
   * caller classifies each as a segment of its own next to the payload's.
   */
  owned: { words: string[]; kind: "state_changing" | "unclassified" }[];
  /** Names of the variable assignments in the command's env prefix (`FOO=1 cmd`, `env FOO=1 cmd`). */
  assigns: string[];
}

/** Options of a wrapper that act on an already running process instead of starting a command. */
const TARGET_OPTS: Record<string, RegExp> = {
  ionice: /^(-[pPug]|--pid$|--pgid$|--uid$|--pid=|--pgid=|--uid=)/,
};

/**
 * Drop what precedes the program: variable assignments, shell keywords (`do`, `then`, `!`, `{`...)
 * and wrapper programs with their options (`env`, `timeout 60`, `xargs -n1`, `nohup`, `time`...).
 * Each wrapper's own options are checked against its allowlist (`owned`).
 */
export function peel(words: string[]): Peeled {
  let i = 0;
  let wrapAt = -1;
  let targets = false;
  const owned: Peeled["owned"] = [];
  const assigns: string[] = [];
  while (i < words.length) {
    const w = words[i];
    const asg = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(w);
    if (asg) assigns.push(asg[1]);
    if (asg || KEYWORDS.has(w)) {
      i++;
      continue;
    }
    const base = basename(w);
    const spec = Object.hasOwn(WRAPPERS, base) ? WRAPPERS[base] : undefined;
    if (!spec) break;
    wrapAt = i;
    targets = false;
    let own: "state_changing" | "unclassified" | undefined;
    i++;
    while (i < words.length) {
      const x = words[i];
      if (x === "--") {
        i++;
        break;
      }
      if (base === "env" && x === "-") {
        i++; // legacy `env - cmd` (= -i)
        continue;
      }
      if (!x.startsWith("-") || x === "-") break;
      if ((base === "command" || base === "builtin") && /^-[vV]/.test(x)) {
        // a lookup, nothing runs (reported as a read-only invocation, not dropped)
        return {
          words: [],
          unparsed: false,
          bare: { words: words.slice(wrapAt), lookup: true, targets: false },
          owned,
          assigns,
        };
      }
      if (base === "env" && (x.startsWith("-S") || x.startsWith("--split-string"))) {
        return { words: [], unparsed: true, owned, assigns };
      }
      if (TARGET_OPTS[base]?.test(x)) targets = true;
      const st = flagStep(words, i, spec.flags);
      if (st.verdict === "write") own = "state_changing";
      else if (st.verdict === "unknown" && own === undefined) own = "unclassified";
      i = Math.max(st.next, i + 1);
    }
    if (own) owned.push({ words: words.slice(wrapAt, Math.min(i, words.length)), kind: own });
    i += spec.positional ?? 0;
  }
  if (wrapAt >= 0 && i >= words.length) {
    return {
      words: [],
      unparsed: false,
      bare: { words: words.slice(wrapAt), lookup: false, targets },
      owned,
      assigns,
    };
  }
  return { words: words.slice(i), unparsed: false, owned, assigns };
}
