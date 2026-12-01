// Classifier for programs outside the baton/bd/git/gh/herdr families. Design rule (spec §3.5, fail
// safe): a program is `read_only` only when it is on the READ-ONLY ALLOWLIST (and, for the few
// mixed ones, used in a read-only form). Known writers are `state_changing`. Everything else
// (interpreters with an inline payload or a script file, `python3 -c`, `node -e`, `perl -e`, an
// unknown tool...) is `unclassified`: counted apart, never a pass and never off-table.

import type { CommandKind } from "./classify.ts";
import type { Tok } from "./shell.ts";

/** Programs that only read (their output may be redirected: see `redirectVerdict`). */
const READ_ONLY = new Set([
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

function findVerdict(args: string[]): CommandKind {
  const bad = ["-delete", "-fprint", "-fprint0", "-fprintf", "-fls"];
  return args.some((a) => bad.includes(a)) ? "state_changing" : "read_only";
}

function sortVerdict(args: string[]): CommandKind {
  const out = args.some((a) =>
    a === "--output" || a.startsWith("--output=") || short(a, /^-[A-Za-z]*o/)
  );
  if (out) return "state_changing";
  return args.some((a) => a.startsWith("--compress-program")) ? "unclassified" : "read_only";
}

function uniqVerdict(args: string[]): CommandKind {
  // `uniq IN OUT` writes OUT
  const pos = args.filter((a) => !a.startsWith("-") || a === "-");
  return pos.length > 1 ? "state_changing" : "read_only";
}

const SED_WRITES = /(?:^|[;{}\n\s!])[we](?:\s|$)|\/[0-9A-Za-z]*[we][0-9A-Za-z]*(?=\s|;|}|$)/;

function sedVerdict(args: string[]): CommandKind {
  const scripts: string[] = [];
  let sawScriptFlag = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (w === "--in-place" || w.startsWith("--in-place=") || short(w, /^-[A-Za-z]*i/)) {
      return "state_changing";
    }
    if (w === "-f" || w.startsWith("--file") || short(w, /^-[A-Za-z]*f/)) return "unclassified";
    if (w === "-e" || w === "--expression") {
      sawScriptFlag = true;
      scripts.push(args[++i] ?? "");
    } else if (w.startsWith("--expression=")) {
      sawScriptFlag = true;
      scripts.push(w.slice(13));
    } else if (w.startsWith("-")) {
      continue;
    } else pos.push(w);
  }
  if (!sawScriptFlag && pos.length) scripts.push(pos[0]);
  return scripts.some((s) => SED_WRITES.test(s)) ? "unclassified" : "read_only";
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
      /^--(data(-[a-z]+)?|form(-string)?|upload-file|json|output|remote-name(-all)?|dump-header|cookie-jar|trace(-ascii)?)(=|$)/
        .test(w) || short(w, /^-[A-Za-z]*[dFToOJDc]/)
    ) return "state_changing";
  }
  return "unclassified"; // a plain GET is not on the allowlist
}

function denoVerdict(args: string[]): CommandKind {
  const sub = args.find((a) => !a.startsWith("-"));
  if (sub === "check" || sub === "test" || sub === "lint") return "read_only";
  if (sub === "fmt") return args.includes("--check") ? "read_only" : "state_changing";
  return "unclassified"; // run, eval, task, install, compile, repl...
}

export function classifyProgram(prog: string, words: string[]): CommandKind {
  const args = words.slice(1);
  if (WRITERS.has(prog)) return "state_changing";
  if (!READ_ONLY.has(prog)) return "unclassified";
  switch (prog) {
    case "find":
      return findVerdict(args);
    case "sort":
      return sortVerdict(args);
    case "uniq":
      return uniqVerdict(args);
    case "sed":
      return sedVerdict(args);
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
