// Classifier for programs outside the baton/bd/git/gh/herdr families. Design rule (spec §3.5, fail
// safe): a program is `read_only` only when it is on the READ-ONLY ALLOWLIST (and, for the few
// mixed ones, used in a read-only form). Known writers are `state_changing`. Everything else
// (interpreters with an inline payload or a script file, `python3 -c`, `node -e`, `perl -e`, an
// unknown tool...) is `unclassified`: counted apart, never a pass and never off-table.

import type { CommandKind } from "./classify.ts";
import type { Tok } from "./shell.ts";
import { DENO_SPECS, findFlags, FLAG_SPECS, type FlagVerdict, scanFlags } from "./flags.ts";

/**
 * Programs that only read (their output may be redirected: see `redirectVerdict`). Each one also
 * needs a flag allowlist in `FLAG_SPECS` (flags.ts): a flag outside it is `unclassified`.
 */
export const READ_ONLY = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "egrep",
  "fgrep",
  "sort",
  "uniq",
  "cut",
  "tr",
  "jq",
  "echo",
  "printf",
  "pwd",
  "date",
  "true",
  "false",
  "test",
  "[",
  "[[",
  ":",
  "stat",
  "file",
  "which",
  "type",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "diff",
  "cmp",
  "comm",
  "paste",
  "join",
  "column",
  "nl",
  "tac",
  "rev",
  "fold",
  "expand",
  "unexpand",
  "od",
  "xxd",
  "hexdump",
  "strings",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "shasum",
  "cksum",
  "du",
  "df",
  "id",
  "whoami",
  "uname",
  "hostname",
  "printenv",
  "seq",
  "expr",
  "sleep",
  "tree",
  "less",
  "more",
  "ps",
  "pgrep",
  "nproc",
  "uptime",
  "cd",
  "pushd",
  "popd",
  "read",
  "return",
  "exit",
  "shift",
  "wait",
  "export",
  "unset",
  "local",
  "declare",
  "typeset",
  "readonly",
  "hash",
  "getopts",
  "let",
  "break",
  "continue",
  "find",
  "sed",
  "awk",
  "gawk",
  "mawk",
  "rg",
  "deno",
  "curl",
]);

/** Programs that change files, processes or the network by definition. */
const WRITERS = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "tee",
  "dd",
  "wget",
  "chmod",
  "chown",
  "chgrp",
  "ln",
  "mkdir",
  "touch",
  "truncate",
  "install",
  "mkfifo",
  "mknod",
  "rsync",
  "shred",
  "ditto",
  "patch",
  "sponge",
  "kill",
  "pkill",
  "killall",
  "unlink",
]);

const short = (w: string, re: RegExp) => /^-[^-]/.test(w) && re.test(w);

const SEVERITY: Record<CommandKind, number> = {
  read_only: 0,
  unclassified: 1,
  state_changing: 2,
};
const worse = (a: CommandKind, b: CommandKind): CommandKind => SEVERITY[b] > SEVERITY[a] ? b : a;
const fromFlags = (v: FlagVerdict): CommandKind =>
  v === "write" ? "state_changing" : v === "unknown" ? "unclassified" : "read_only";

function findVerdict(args: string[]): CommandKind {
  return fromFlags(findFlags(args));
}

/**
 * A short cluster of `sort` that writes: `-o f`, `-of`, `-no f`. The rest of the word after a
 * value-taking flag (-k -S -t -T) is that flag's value, so `-to` is a separator `o`, not `-o`.
 */
function clusterWrites(a: string, writeChars: string, valueChars: string): boolean {
  if (!/^-[^-]/.test(a)) return false;
  for (const c of a.slice(1)) {
    if (writeChars.includes(c)) return true;
    if (valueChars.includes(c)) return false;
  }
  return false;
}
const sortShortWrites = (a: string) => clusterWrites(a, "o", "kStT");

function sortVerdict(args: string[]): CommandKind {
  // `-o f`, `-of`, `-no f`, `--output f`, `--output=f` and GNU's unambiguous abbreviations
  const out = args.some((a) => /^--o(u(t(p(u(t)?)?)?)?)?(=|$)/.test(a) || sortShortWrites(a));
  if (out) return "state_changing";
  return args.some((a) => /^--comp/.test(a)) ? "unclassified" : "read_only";
}

function uniqVerdict(args: string[]): CommandKind {
  // `uniq IN OUT` writes OUT; the values of -f/-s/-w are not operands
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (
      a === "-f" || a === "-s" || a === "-w" || a === "--skip-fields" ||
      a === "--skip-chars" || a === "--check-chars"
    ) i++;
    else if (!a.startsWith("-") || a === "-") pos.push(a);
  }
  return pos.length > 1 ? "state_changing" : "read_only";
}

/** `tree -o f`, `less -o f`/`-O f`: a log or listing written to a file. */
function outFileVerdict(args: string[], writeChars: string, valueChars: string): CommandKind {
  return args.some((a) => clusterWrites(a, writeChars, valueChars) || /^--output(=|$)/.test(a))
    ? "state_changing"
    : "read_only";
}

function xxdVerdict(args: string[]): CommandKind {
  // `xxd [opts] [infile [outfile]]`: a second operand is written
  const pos = args.filter((a) => !a.startsWith("-") || a === "-");
  return pos.length > 1 ? "state_changing" : "read_only";
}

type SedScan = "ok" | "write" | "unparsed";

/**
 * Scan a sed script command by command. `write`: `w`/`W` (file output), `e` (runs a command) as a
 * command or an `s` flag. `unparsed`: `r`/`R` (read with effects) or anything this reader does not
 * understand. A script that is neither is plain text processing.
 */
export function scanSedScript(s: string): SedScan {
  let i = 0;
  let unparsed = false;
  const n = s.length;
  const eol = () => {
    while (i < n && s[i] !== "\n") i++;
  };
  /** Skip a delimited section (regex or replacement), honouring backslash escapes. */
  const section = (d: string): boolean => {
    while (i < n) {
      if (s[i] === "\\") i += 2;
      else if (s[i] === d) {
        i++;
        return true;
      } else i++;
    }
    return false;
  };
  const address = (): boolean => {
    for (let part = 0; part < 2; part++) {
      if (part === 1) {
        if (s[i] !== ",") break;
        i++;
        while (s[i] === " ") i++;
      }
      const c = s[i];
      if (c === "$") i++;
      else if (c !== undefined && /[0-9]/.test(c)) {
        while (i < n && /[0-9]/.test(s[i])) i++;
        if (s[i] === "~") {
          i++;
          while (i < n && /[0-9]/.test(s[i])) i++;
        }
      } else if ((c === "+" || c === "~") && part === 1) {
        i++;
        while (i < n && /[0-9]/.test(s[i])) i++;
      } else if (c === "/" || c === "\\") {
        let d = "/";
        if (c === "\\") {
          i++;
          d = s[i] ?? "";
          if (d === "" || d === "\n" || d === "\\") return false;
        }
        i++;
        if (!section(d)) return false;
        while (i < n && /[IM]/.test(s[i])) i++;
      } else return part === 0; // no address at all is fine; `1,` with no second one is not
    }
    return true;
  };
  while (i < n) {
    while (i < n && /[\s;]/.test(s[i])) i++;
    if (i >= n) break;
    if (s[i] === "#") {
      eol();
      continue;
    }
    if (!address()) return "unparsed";
    while (i < n && /[ \t]/.test(s[i])) i++;
    while (s[i] === "!") {
      i++;
      while (i < n && /[ \t]/.test(s[i])) i++;
    }
    const c = s[i++];
    if (c === undefined) return "unparsed"; // an address with no command
    if (c === "w" || c === "W" || c === "e") return "write";
    if (c === "r" || c === "R") {
      unparsed = true;
      eol();
    } else if (c === "s") {
      const d = s[i++];
      if (d === undefined || d === "\n" || d === "\\") return "unparsed";
      if (!section(d) || !section(d)) return "unparsed";
      while (i < n && /[0-9A-Za-z]/.test(s[i])) {
        if (s[i] === "w" || s[i] === "e") return "write";
        i++;
      }
    } else if (c === "y") {
      const d = s[i++];
      if (d === undefined || d === "\n" || d === "\\") return "unparsed";
      if (!section(d) || !section(d)) return "unparsed";
    } else if (c === "a" || c === "i" || c === "c") {
      // text to the end of the line; a trailing backslash continues it
      while (i < n) {
        if (s[i] === "\\") i += 2;
        else if (s[i] === "\n") break;
        else i++;
      }
    } else if (c === ":" || c === "b" || c === "t" || c === "T") {
      while (i < n && s[i] !== "\n" && s[i] !== ";") i++;
    } else if ("qQlL".includes(c)) {
      while (i < n && /[ \t0-9]/.test(s[i])) i++;
    } else if (c === "{" || c === "}" || "=dDgGhHnNpPxzF".includes(c)) {
      // no argument
    } else return "unparsed";
    while (i < n && /[ \t]/.test(s[i])) i++;
    if (i < n && !/[\n;}]/.test(s[i])) {
      if (c !== "{") return "unparsed"; // junk after a command
    }
  }
  return unparsed ? "unparsed" : "ok";
}

const SED_LONG = [
  "quiet",
  "silent",
  "regexp-extended",
  "separate",
  "unbuffered",
  "null-data",
  "binary",
  "follow-symlinks",
  "posix",
  "debug",
  "sandbox",
  "line-length",
  "expression",
  "file",
  "in-place",
];

function sedVerdict(args: string[]): CommandKind {
  const scripts: string[] = [];
  let sawScript = false;
  let inPlace = false;
  let unparsed = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (w.startsWith("--")) {
      const [name, ...v] = w.slice(2).split("=");
      const hit = SED_LONG.filter((l) => l.startsWith(name));
      const long = SED_LONG.includes(name) ? name : hit.length === 1 ? hit[0] : "";
      const hasVal = v.length > 0;
      if (long === "in-place") inPlace = true;
      else if (long === "expression") {
        sawScript = true;
        scripts.push(hasVal ? v.join("=") : (args[++i] ?? ""));
      } else if (long === "file") {
        sawScript = true;
        unparsed = true; // a script file is not inspected
        if (!hasVal) i++;
      } else if (long === "line-length") {
        if (!hasVal) i++;
      } else if (long === "") unparsed = true;
      continue;
    }
    if (w.startsWith("-") && w !== "-") {
      // a cluster of short options; `e`, `f`, `l` take the rest of the word or the next word
      for (let j = 1; j < w.length; j++) {
        const c = w[j];
        const rest = w.slice(j + 1);
        if (c === "i") {
          inPlace = true; // the rest is the backup suffix
          break;
        }
        if (c === "e") {
          sawScript = true;
          scripts.push(rest !== "" ? rest : (args[++i] ?? ""));
          break;
        }
        if (c === "f") {
          sawScript = true;
          unparsed = true;
          if (rest === "") i++;
          break;
        }
        if (c === "l") {
          if (rest === "") i++;
          break;
        }
        if (!"nErsuzb".includes(c)) unparsed = true;
      }
      continue;
    }
    pos.push(w);
  }
  if (!sawScript && pos.length) scripts.push(pos[0]);
  if (inPlace) return "state_changing";
  const r = scanSedScript(scripts.join("\n"));
  if (r === "write") return "state_changing";
  return unparsed || r === "unparsed" ? "unclassified" : "read_only";
}

const AWK_RISK = /system\s*\(|getline|\||>|\bclose\s*\(|\bfflush\s*\(/;

function awkVerdict(args: string[]): CommandKind {
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (w === "-F" || w === "-v" || w === "--field-separator" || w === "--assign") i++;
    else if (/^-[Fv]./.test(w) || /^--(field-separator|assign)=/.test(w)) continue;
    else if (w.startsWith("-") && w !== "-") return "unclassified"; // -f, -i, -e, --include...
    else pos.push(w);
  }
  if (pos.length === 0) return "unclassified";
  return AWK_RISK.test(pos[0]) ? "unclassified" : "read_only";
}

function dateVerdict(args: string[]): CommandKind {
  return args.some((a) => a === "--set" || a.startsWith("--set=") || short(a, /^-[A-Za-z]*s/))
    ? "state_changing"
    : "read_only";
}

function curlVerdict(args: string[]): CommandKind {
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    let method: string | undefined;
    if (w === "-X" || w === "--request") method = args[++i];
    else if (w.startsWith("--request=")) method = w.slice(10);
    else if (w.startsWith("-X")) method = w.slice(2);
    if (method !== undefined) {
      if (!["GET", "HEAD"].includes(method.toUpperCase())) return "state_changing";
      continue;
    }
    if (
      /^--(data(-[a-z]+)?|form(-string)?|upload-file|json|output(-dir)?|remote-name(-all)?|dump-header|cookie-jar|trace(-ascii)?|stderr|libcurl|hsts|alt-svc|etag-save|create-dirs)(=|$)/
        .test(w) || short(w, /^-[A-Za-z]*[dFToOJDc]/)
    ) return "state_changing";
  }
  return "unclassified"; // a plain GET is not on the allowlist
}

function denoVerdict(args: string[]): CommandKind {
  const sub = args.find((a) => !a.startsWith("-"));
  if (sub === undefined) {
    return args.length === 1 && (args[0] === "--version" || args[0] === "-V")
      ? "read_only"
      : "unclassified";
  }
  const spec = Object.hasOwn(DENO_SPECS, sub) ? DENO_SPECS[sub] : undefined;
  if (spec) {
    // `lint --fix`, `doc --html`/`--output` write files; a flag off the list is not read
    const rest = args.filter((_, i) => i !== args.indexOf(sub));
    const flags = fromFlags(scanFlags(rest, spec));
    if (sub === "fmt" && !args.includes("--check")) return "state_changing";
    return flags;
  }
  // test, run, task, eval, bench... execute code under the permissions given.
  if (
    args.some((a) =>
      a === "-A" || a === "--allow-all" || /^--allow-(write|run)(=|$)/.test(a) ||
      /^-[A-Za-z]*A/.test(a) && !a.startsWith("--")
    )
  ) return "state_changing";
  return "unclassified"; // test, run, eval, task, bench, install, compile, repl...
}

/** Builtins that evaluate their arguments as expressions or assignments. */
const EVALUATING = new Set([
  "test",
  "[",
  "[[",
  "export",
  "unset",
  "local",
  "declare",
  "typeset",
  "readonly",
  "read",
  "getopts",
  "wait",
  "hash",
]);

/** Text that makes the shell run code or evaluate a subscript, even inside single quotes. */
const EVAL_TEXT = /\$\(|`|\$\{|\[[^\]]*\]/;

/**
 * `let` evaluates every argument as arithmetic. The others do so for assignment words, `-i`,
 * `-v` and subscripts: any argument text (single quotes included) with a substitution, `${`,
 * `$((` or an array subscript makes the call `unclassified`.
 */
function evaluatesArguments(prog: string, args: string[]): boolean {
  if (prog === "let") return true;
  const evaluating = EVALUATING.has(prog) ||
    prog === "printf" && args.some((a) => /^-[A-Za-z]*v/.test(a) && !a.startsWith("--"));
  return evaluating && args.some((a) => EVAL_TEXT.test(a));
}

export function classifyProgram(prog: string, words: string[]): CommandKind {
  const args = words.slice(1);
  if (WRITERS.has(prog)) return "state_changing";
  if (!READ_ONLY.has(prog)) return "unclassified";
  if (evaluatesArguments(prog, args)) return "unclassified";
  const spec = Object.hasOwn(FLAG_SPECS, prog) ? FLAG_SPECS[prog] : undefined;
  if (!spec) return "unclassified"; // on the list but with no flag allowlist: never read_only
  return worse(fromFlags(scanFlags(args, spec)), classifyKnown(prog, args));
}

function classifyKnown(prog: string, args: string[]): CommandKind {
  switch (prog) {
    case "find":
      return findVerdict(args);
    case "sort":
      return sortVerdict(args);
    case "uniq":
      return uniqVerdict(args);
    case "sed":
      return sedVerdict(args);
    case "tree":
      return outFileVerdict(args, "o", "LPIHT");
    case "less":
      return outFileVerdict(args, "oO", "bhjkpPtTyzxD");
    case "xxd":
      return xxdVerdict(args);
    case "file":
      return args.some((a) => short(a, /^-[A-Za-z]*C/) || a === "--compile")
        ? "state_changing"
        : "read_only";
    case "hostname":
      return args.some((a) => !a.startsWith("-") || short(a, /^-[A-Za-z]*F/) || a === "--file")
        ? "state_changing"
        : "read_only";
    case "awk":
    case "gawk":
    case "mawk":
      return awkVerdict(args);
    case "date":
      return dateVerdict(args);
    case "curl":
      return curlVerdict(args);
    case "deno":
      return denoVerdict(args);
    case "rg":
      return args.some((a) => a === "--pre" || a.startsWith("--pre="))
        ? "unclassified"
        : "read_only";
    default:
      return "read_only";
  }
}

/** Redirection targets that are not a file write. */
const SAFE_TARGET = /^\/dev\/(null|stderr|stdout|tty|fd\/\d+)$/;

/** Operators that open their target for writing. `<`, `<<`, `<<<` and `<&` do not. */
const WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>", "<>", ">&"]);

/** Whether an unquoted or double-quoted `$`, or a substitution, makes the text computed. */
function isComputed(t: Tok, from: number): boolean {
  if (t.subs.some((s) => s.to > from)) return true;
  for (let i = from; i < t.text.length; i++) {
    if (
      t.text[i] === "$" && (t.q[i] === "u" || t.q[i] === "d") &&
      /[A-Za-z_{(0-9@*#?!$-]/.test(t.text[i + 1] ?? "")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Redirections of a command, read from tokens: an operator counts only where the tokenizer saw it
 * unquoted (`echo ok>out`, `cmd 2>err`, `>>f`, `&>f`, `>|f`, `<>f`); a quoted or escaped `>` is
 * text. `write`: some operator opens a real path for writing. `unknown`: one would, but its
 * target is a substitution or variable (counted unclassified). `/dev/null`, `/dev/stdout`,
 * `/dev/stderr` and fd duplications (`2>&1`, `>&2`, `2>&-`) are not writes.
 */
export function redirectVerdict(toks: Tok[]): "none" | "write" | "unknown" {
  let unknown = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!t.redir || !WRITE_OPS.has(t.redir.op)) continue;
    const attached = t.text.length > t.redir.at + t.redir.op.length;
    const tgt = attached ? t : toks[i + 1];
    if (tgt === undefined) continue;
    const from = attached ? t.redir.at + t.redir.op.length : 0;
    if (isComputed(tgt, from)) {
      unknown = true;
      continue;
    }
    const target = tgt.text.slice(from);
    if (t.redir.op === ">&" && /^(\d+|-)-?$/.test(target)) continue; // fd duplication or close
    if (SAFE_TARGET.test(target)) continue;
    return "write";
  }
  return unknown ? "unknown" : "none";
}
