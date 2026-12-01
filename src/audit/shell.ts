// Shell text reader for the audit classifier: splits a Bash command into command segments of
// words, collects the bodies of command substitutions, and peels keywords and wrapper programs
// off the head of a segment. It never decides what a command does (classify.ts does); what it
// cannot read it reports (`unparsed`, `unparsed` peel), and the caller counts that `unclassified`.

/**
 * `$((...))` starting at `i`: the index just after its closing `))`, or -1 when the text there is
 * not an arithmetic expansion (`$( (a) | (b) )` is a command substitution).
 */
export function arithEnd(s: string, i: number): number {
  if (!s.startsWith("$((", i)) return -1;
  const inner = scanParen(s, i + 3);
  return inner.ok && s[inner.end + 1] === ")" ? inner.end + 2 : -1;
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

export interface Tokens {
  segs: string[][];
  /** Bodies of `$(...)`, backticks and `<(...)`/`>(...)` outside single quotes (also inside "..."). */
  subs: string[];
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

/** Split into command segments (on && || ; | & and newlines outside quotes) of words. */
export function tokenizeFull(command: string): Tokens {
  const { src, live, odd } = stripHeredocs(command);
  const segs: string[][] = [];
  const subs: string[] = [];
  let unparsed = odd;
  let words: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | null = null;
  let group = 0; // open `( ... )` subshell groups
  const endWord = () => {
    if (has) words.push(cur);
    cur = "";
    has = false;
  };
  const endSeg = () => {
    endWord();
    if (words.length) segs.push(words);
    words = [];
  };
  const take = (s: Scan) => {
    subs.push(s.body);
    if (!s.ok) unparsed = true;
  };
  // `$(...)` and backticks inside text the shell expands (an arithmetic or `${...}` body, an
  // unquoted heredoc body) run too.
  const takeExpansions = (body: string) => {
    for (let i = 0; i < body.length; i++) {
      if (body[i] === "\\") i++;
      else if (body[i] === "$" && body[i + 1] === "(") {
        const s = scanParen(body, i + 2);
        take(s);
        i = s.end;
      } else if (body[i] === "`") {
        const s = scanBacktick(body, i + 1);
        take(s);
        i = s.end;
      }
    }
  };
  // `$((..))` and `${..}` are kept whole in the word; returns the last index used, or -1.
  const expansion = (i: number): number => {
    const a = arithEnd(src, i);
    if (a >= 0) {
      cur += src.slice(i, a);
      has = true;
      takeExpansions(src.slice(i + 3, a - 2));
      return a - 1;
    }
    if (src[i + 1] === "{") {
      const s = scanBrace(src, i + 2);
      if (!s.ok) unparsed = true;
      cur += src.slice(i, s.end + 1);
      has = true;
      takeExpansions(s.body);
      return s.end;
    }
    return -1;
  };
  let ex = -1;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === "\\" && src[i + 1] === "\n") {
        i++; // a line continuation is removed
      } else if (c === "\\" && i + 1 < src.length) {
        cur += src[++i];
      } else if (c === '"') {
        quote = null;
      } else if (c === "$" && (ex = expansion(i)) >= 0) {
        i = ex;
      } else if (c === "$" && src[i + 1] === "(") {
        const s = scanParen(src, i + 2);
        take(s);
        cur += src.slice(i, s.end + 1);
        i = s.end;
      } else if (c === "`") {
        const s = scanBacktick(src, i + 1);
        take(s);
        cur += src.slice(i, s.end + 1);
        i = s.end;
      } else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === "\\" && src[i + 1] === "\n") {
      i++; // a line continuation is removed: no character, no word break
    } else if (c === "\\" && i + 1 < src.length) {
      cur += src[++i];
      has = true;
    } else if (c === "$" && (ex = expansion(i)) >= 0) {
      i = ex;
    } else if (c === "$" && src[i + 1] === "'") {
      // `$'...'` (escapes not decoded here): not read, so the command is unclassified
      const e = ansiEnd(src, i);
      cur += src.slice(i + 2, e < 0 ? src.length : e);
      has = true;
      unparsed = true;
      i = e < 0 ? src.length : e;
    } else if (c === "$" && (src[i + 1] === '"' || src[i + 1] === "[")) {
      unparsed = true; // `$"..."` and `$[...]`: forms this reader does not follow
      cur += c;
      has = true;
    } else if (c === "$" && src[i + 1] === "(") {
      const s = scanParen(src, i + 2);
      take(s);
      cur += src.slice(i, s.end + 1);
      has = true;
      i = s.end;
    } else if (c === "`") {
      const s = scanBacktick(src, i + 1);
      take(s);
      cur += src.slice(i, s.end + 1);
      has = true;
      i = s.end;
    } else if (c === "(" && (cur === "<" || cur === ">")) {
      const s = scanParen(src, i + 1); // process substitution
      take(s);
      cur = "";
      has = false;
      i = s.end;
    } else if (c === "#" && !has) {
      while (i + 1 < src.length && src[i + 1] !== "\n") i++;
    } else if (c === "&" && src[i + 1] === ">") {
      cur += c; // `&>` redirection, not a separator
      has = true;
    } else if (c === "&" && cur.endsWith(">")) {
      cur += c; // `2>&1`
      has = true;
    } else if (c === "|" && cur.endsWith(">") && src[i + 1] !== "|") {
      cur += c; // `>|` (clobber redirection), not a pipe
      has = true;
    } else if (c === ";" || c === "|" || c === "&" || c === "\n") {
      if (c !== "\n" && src[i + 1] === c) i++;
      endSeg();
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
    } else if (c === "(") {
      // A subshell starts a command; anywhere else (`f()`, `case x in a)`) it is not readable.
      if (!has && words.every((w) => KEYWORDS.has(w))) group++;
      else unparsed = true;
      endWord();
    } else if (c === ")") {
      if (group > 0) {
        group--;
        endSeg();
      } else {
        unparsed = true;
        endWord();
      }
    } else {
      cur += c;
      has = true;
    }
  }
  if (quote !== null || group > 0) unparsed = true;
  endSeg();
  // An unquoted heredoc body is expanded by the shell: its `$(...)` and backticks run.
  for (const body of live) takeExpansions(body);
  return { segs, subs, unparsed };
}

export function tokenize(command: string): string[][] {
  return tokenizeFull(command).segs;
}

export function dropRedirections(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^\d*(>>?|<|>\||<>|>&)$/.test(w) || w === "&>" || w === "&>>") {
      i++; // the target
      continue;
    }
    if (/^\d*(>>?|<|>\||<>)./.test(w) || /^&>>?./.test(w) || /^\d*>&[^\s]*$/.test(w)) continue;
    out.push(w);
  }
  return out;
}

// ---- wrappers ----------------------------------------------------------------

interface WrapperSpec {
  /** Options that take the next word as their value. */
  value: ReadonlySet<string>;
  /** Positional words that follow the options (`timeout DURATION`). */
  positional?: number;
}
const none: ReadonlySet<string> = new Set();
const WRAPPERS: Record<string, WrapperSpec> = {
  nohup: { value: none },
  setsid: { value: none },
  command: { value: none },
  builtin: { value: none },
  exec: { value: new Set(["-a"]) },
  time: { value: new Set(["-f", "-o", "--format", "--output"]) },
  nice: { value: new Set(["-n", "--adjustment"]) },
  ionice: { value: new Set(["-c", "-n", "-p", "--class", "--classdata", "--pid"]) },
  sudo: {
    value: new Set([
      "-u",
      "-g",
      "-h",
      "-p",
      "-C",
      "-D",
      "-R",
      "-T",
      "-U",
      "-r",
      "-t",
      "--user",
      "--group",
      "--host",
      "--prompt",
      "--chdir",
      "--role",
      "--type",
    ]),
  },
  doas: { value: new Set(["-u", "-C"]) },
  env: { value: new Set(["-u", "-C", "--unset", "--chdir"]) },
  timeout: { value: new Set(["-s", "-k", "--signal", "--kill-after"]), positional: 1 },
  stdbuf: { value: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]) },
  xargs: {
    value: new Set([
      "-n",
      "-I",
      "-L",
      "-P",
      "-d",
      "-E",
      "-s",
      "-a",
      "--max-args",
      "--max-lines",
      "--max-procs",
      "--delimiter",
      "--eof",
      "--max-chars",
      "--arg-file",
    ]),
  },
  watch: { value: new Set(["-n", "--interval"]) },
};

const basename = (w: string) => w.split("/").pop() ?? "";

export interface Peeled {
  /** Starts at the program that really runs (empty when nothing runs). */
  words: string[];
  /** A wrapper whose payload cannot be read here (`env -S`). */
  unparsed: boolean;
}

/**
 * Drop what precedes the program: variable assignments, shell keywords (`do`, `then`, `!`, `{`...)
 * and wrapper programs with their options (`env`, `timeout 60`, `xargs -n1`, `nohup`, `time`...).
 */
export function peel(words: string[]): Peeled {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w) || KEYWORDS.has(w)) {
      i++;
      continue;
    }
    const base = basename(w);
    const spec = Object.hasOwn(WRAPPERS, base) ? WRAPPERS[base] : undefined;
    if (!spec) break;
    i++;
    while (i < words.length) {
      const x = words[i];
      if (x === "--") {
        i++;
        break;
      }
      if (!x.startsWith("-") || x === "-") break;
      if ((base === "command" || base === "builtin") && /^-[vV]/.test(x)) {
        return { words: [], unparsed: false }; // a lookup, nothing runs
      }
      if (base === "env" && (x.startsWith("-S") || x.startsWith("--split-string"))) {
        return { words: [], unparsed: true };
      }
      i++;
      if (spec.value.has(x)) i++;
    }
    i += spec.positional ?? 0;
  }
  return { words: words.slice(i), unparsed: false };
}
