// Shell text reader for the audit classifier: splits a Bash command into command segments of
// words, collects the bodies of command substitutions, and peels keywords and wrapper programs
// off the head of a segment. It never decides what a command does (classify.ts does); what it
// cannot read it reports (`unparsed`, `unparsed` peel), and the caller counts that `unclassified`.

const HEREDOC_OP = /(?<!<)<<(?!<)(-?)[ \t]*([^\s<>|&;()]+)/g;

/**
 * Replace heredoc operators and bodies by a marker so body lines are not read as commands. The
 * rest of the operator's line stays command text. A heredoc whose terminator line is not found is
 * left alone (its lines are then read as commands: conservative). Bodies of heredocs whose
 * delimiter is unquoted are returned apart: the shell expands `$(...)` and backticks in them, so
 * the caller must inspect those; a quoted delimiter (`'EOF'`, `"EOF"`, `\EOF`) makes it inert.
 */
export function stripHeredocs(cmd: string): { src: string; live: string[] } {
  const lines = cmd.split("\n");
  const out: string[] = [];
  const live: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++];
    let cursor = i; // first body line of the next heredoc on this line
    let broke = false;
    const text = line.replace(HEREDOC_OP, (op: string, dash: string, raw: string) => {
      if (broke) return op;
      const quoted = /['"\\]/.test(raw);
      const delim = raw.replace(/['"\\]/g, "");
      let k = cursor;
      for (; k < lines.length; k++) {
        if ((dash ? lines[k].replace(/^\t+/, "") : lines[k]) === delim) break;
      }
      if (!delim || k >= lines.length) {
        broke = true;
        return op;
      }
      if (!quoted) live.push(lines.slice(cursor, k).join("\n"));
      cursor = k + 1;
      return "<<HEREDOC";
    });
    out.push(text);
    i = cursor;
  }
  return { src: out.join("\n"), live };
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
function scanParen(src: string, from: number): Scan {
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
function scanBacktick(src: string, from: number): Scan {
  for (let i = from; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "`") return { body: src.slice(from, i), end: i, ok: true };
  }
  return { body: src.slice(from), end: src.length, ok: false };
}

/** Split into command segments (on && || ; | & and newlines outside quotes) of words. */
export function tokenizeFull(command: string): Tokens {
  const { src, live } = stripHeredocs(command);
  const segs: string[][] = [];
  const subs: string[] = [];
  let unparsed = false;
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
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === "\\" && i + 1 < src.length) {
        cur += src[++i];
      } else if (c === '"') {
        quote = null;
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
    } else if (c === "\\" && i + 1 < src.length) {
      cur += src[++i];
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
  for (const body of live) {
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
  }
  return { segs, subs, unparsed };
}

export function tokenize(command: string): string[][] {
  return tokenizeFull(command).segs;
}

export function dropRedirections(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^\d*(>>?|<)$/.test(w) || w === "&>" || w === "&>>") {
      i++; // the target
      continue;
    }
    if (/^\d*(>>?|<)./.test(w) || /^&>>?./.test(w) || /^\d*>&\d*$/.test(w)) continue;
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
