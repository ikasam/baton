// Command classifier for `baton audit` (spec §3.5 "Measuring no judgment"): which Bash commands
// change state. Detection only: a wrong "read_only" hides an off-table command, a wrong
// "state_changing" raises a false alarm, so anything the tables do not know is reported as
// `unclassified` (counted apart, never as off-table).

export type CommandKind = "state_changing" | "read_only" | "unclassified";
export type Category = "task_store" | "baton" | "git" | "gh" | "runtime" | "other";

export interface Classified {
  kind: CommandKind;
  category: Category;
  program: string;
  sub?: string;
  /** `baton next|done|task|tick|audit`: matched to the action table by definition. */
  selfMatched?: boolean;
}

export interface Segment {
  /** Words with quotes removed, wrappers and env assignments dropped. */
  words: string[];
  /** `words` without the --state-dir/--beads-dir flags baton appends to printed lines. */
  normalized: string[];
  cls: Classified;
  /**
   * Set on a segment that was already `state_changing` and whose command also redirects output:
   * the base command is matched on its own words, the redirection is audited as a separate write.
   */
  redirect?: "state_changing" | "unclassified";
}
import {
  dropRedirections,
  KEYWORDS,
  peel,
  type Peeled,
  type Tok,
  tokenize,
  tokenizeFull,
} from "./shell.ts";
import { type FlagSpec, scanFlags } from "./flags.ts";
import { bdVerdict, classifyGh, classifyGhApi, GIT_FAMILIES, herdrVerdict } from "./families.ts";
import { classifyProgram, redirectVerdict } from "./programs.ts";
import { execArgs, execEnv, gitGlobalExec, SHELL_STARTUP_ENV, withHazard } from "./exec.ts";

export { tokenize };

const FLAG_WITH_VALUE = new Set(["--state-dir", "--beads-dir"]);

/** Drop the flags baton appends to the lines it prints, so printed and run lines compare. */
export function normalizeWords(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (FLAG_WITH_VALUE.has(w)) {
      i++;
      continue;
    }
    if (/^--(state-dir|beads-dir)=/.test(w)) continue;
    // an installed release prints its wrapper's absolute path: the same program as `baton`
    out.push(out.length === 0 && w.endsWith("/baton") ? "baton" : w);
  }
  return out;
}

/** Tokens of a printed command line, normalized the same way as a run one. */
export function normalizePrinted(line: string): string[] {
  const seg = tokenizeFull(line).toks[0] ?? [];
  return normalizeWords(peel(dropRedirections(seg).map((t) => t.text)).words);
}

// ---- tables ------------------------------------------------------------------

const BD_WRITE = new Set([
  "update",
  "close",
  "create",
  "reopen",
  "delete",
  "assign",
  "defer",
  "undefer",
  "block",
  "unblock",
  "edit",
  "rename",
  "rename-prefix",
  "set-state",
  "merge",
  "move",
  "promote",
  "import",
  "init",
  "hook",
  "unhook",
  "claim",
  "pin",
  "unpin",
  "reset",
  "gate",
  "q",
  "new",
  "add",
  "remove",
  "supersede",
  "duplicate",
  "swarm",
]);
const BD_READ = new Set([
  "show",
  "list",
  "ls",
  "ready",
  "blocked",
  "stats",
  "info",
  "search",
  "count",
  "children",
  "graph",
  "status",
  "version",
  "help",
  "doctor",
  "stale",
  "orphans",
  "find",
  "export",
  "where",
  "context",
  "whoami",
]);
/** `bd <group> <op>`: groups where the second word decides. */
const BD_GROUPS: Record<string, { write: string[]; read: string[] }> = {
  dep: { write: ["add", "remove", "rm", "relate", "unrelate"], read: ["list", "tree", "cycles"] },
  label: { write: ["add", "remove", "rm"], read: ["list", "list-all"] },
  comments: { write: ["add"], read: ["list"] },
  config: { write: ["set", "unset"], read: ["get", "list", "show"] },
  note: { write: ["add"], read: ["list"] },
};

const GIT_WRITE = new Set([
  "add",
  "push",
  "commit",
  "merge",
  "rebase",
  "reset",
  "cherry-pick",
  "revert",
  "am",
  "pull",
  "update-ref",
  "commit-tree",
  // these create or modify local files, objects or refs
  "fetch",
  "clone",
  "init",
  "checkout",
  "switch",
  "restore",
  "clean",
  "gc",
  "prune",
  "prune-packed",
  "repack",
  "pack-refs",
  "maintenance",
  "rm",
  "mv",
  "apply",
  "bisect",
  "read-tree",
  "checkout-index",
  "write-tree",
  "mktree",
  "update-index",
  "index-pack",
  "unpack-objects",
  "pack-objects",
  "fast-import",
  "filter-branch",
  "replace",
  "sparse-checkout",
  "lfs",
  "svn",
  "merge-file",
  "unpack-file",
  "unbundle",
  "rerere",
  "scalar",
]);
/** Read-only git commands that can still write a file with an output flag. */
const GIT_OUTPUT_FLAG = new Set(["log", "diff", "show", "diff-tree", "whatchanged", "range-diff"]);
const GIT_OUTPUT_RE = /^--(ou|out|outp|outpu|output)(=|$)/;

function gitSpecial(sub: string, rest: string[]): CommandKind | undefined {
  const flagged = (re: RegExp) => rest.some((a) => re.test(a));
  switch (sub) {
    case "archive": // writes the archive to a file with -o / --output, else to stdout
      return flagged(/^(-o.*|--output(=.*)?)$/) ? "state_changing" : "unclassified";
    case "bundle":
      return rest[0] === "create" ? "state_changing" : "unclassified";
    case "format-patch":
      return rest.includes("--stdout") && !flagged(/^(-o.*|--output-directory(=.*)?)$/)
        ? "read_only"
        : "state_changing";
    case "hash-object":
      return flagged(/^(-w|--stdin-paths)$/) ? "state_changing" : "read_only";
    default:
      return undefined;
  }
}
const GIT_READ = new Set([
  "status",
  "log",
  "diff",
  "show",
  "ls-files",
  "ls-tree",
  "rev-parse",
  "rev-list",
  "blame",
  "grep",
  "describe",
  "merge-base",
  "cat-file",
  "shortlog",
  "name-rev",
  "for-each-ref",
  "show-ref",
  "check-ignore",
  "diff-tree",
]);
const GIT_VALUE_OPTS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

const HERDR_WRITE = new Set([
  "create",
  "close",
  "rename",
  "send",
  "send-text",
  "send-keys",
  "run",
  "split",
  "start",
  "stop",
  "kill",
  "focus",
  "move",
  "resize",
  "new",
  "delete",
  "agent-start",
  "set",
]);
const HERDR_GROUPS = new Set(["pane", "tab", "workspace", "agent", "window", "session"]);
const HERDR_READ = new Set(["read", "list", "get", "state", "status", "info", "show", "ls"]);

const BATON_SELF = new Set([
  "next",
  "done",
  "task",
  "tick",
  "audit",
  "other-handled",
  "event-disposed",
  "dispatch",
  "day",
  "worker",
  "session",
  "epic",
  "request",
]);

function firstNonOption(words: string[], start: number, valueOpts: Set<string>): number {
  for (let i = start; i < words.length; i++) {
    const w = words[i];
    if (valueOpts.has(w)) {
      i++;
      continue;
    }
    if (w.startsWith("-")) continue;
    return i;
  }
  return -1;
}

export function classifyWords(words: string[]): Classified {
  const prog = (words[0] ?? "").split("/").pop() ?? "";
  const mk = (
    kind: CommandKind,
    category: Category,
    sub?: string,
    extra: Partial<Classified> = {},
  ): Classified => ({ kind, category, program: prog, sub, ...extra });
  switch (prog) {
    case "baton": {
      const sub = words.slice(1).find((w) => !w.startsWith("-"));
      if (sub && BATON_SELF.has(sub)) {
        return mk("state_changing", "baton", sub, { selfMatched: true });
      }
      if (sub === "report") return mk("read_only", "baton", sub);
      return mk(sub ? "state_changing" : "read_only", "baton", sub);
    }
    case "bd": {
      const r = bdVerdict(words.slice(1), BD_WRITE, BD_READ, BD_GROUPS);
      return mk(withHazard(r.kind, execArgs("bd", words.slice(1))), "task_store", r.sub);
    }
    case "git": {
      const i = firstNonOption(words, 1, GIT_VALUE_OPTS);
      if (i < 0) return mk("read_only", "git");
      const sub = words[i];
      const rest = words.slice(i + 1);
      // Config injected on the command line, or an option that runs a program: never read-only.
      const hz = gitGlobalExec(words.slice(1, i)) || execArgs("git", rest);
      if (GIT_WRITE.has(sub)) return mk("state_changing", "git", sub);
      if (GIT_READ.has(sub)) {
        // `git diff --output=f`, `git log --output f`: the flag writes a file
        const out = GIT_OUTPUT_FLAG.has(sub) && rest.some((a) => GIT_OUTPUT_RE.test(a));
        return mk(out ? "state_changing" : withHazard("read_only", hz), "git", sub);
      }
      const special = gitSpecial(sub, rest);
      if (special) return mk(withHazard(special, hz), "git", sub);
      const fam = GIT_FAMILIES[sub];
      if (fam) return mk(withHazard(fam(rest), hz), "git", sub);
      return mk("unclassified", "git", sub); // add, checkout, switch, restore, mv, rm, clean...
    }
    case "gh": {
      const args = words.slice(1);
      const hz = execArgs("gh", args);
      const apiAt = args.findIndex((w) => !w.startsWith("-"));
      if (apiAt >= 0 && args[apiAt] === "api") {
        return mk(withHazard(classifyGhApi(args.slice(apiAt + 1)), hz), "gh", "api");
      }
      const r = classifyGh(args);
      return mk(withHazard(r.kind, hz), "gh", r.sub);
    }
    case "herdr": {
      const r = herdrVerdict(words.slice(1), HERDR_GROUPS, HERDR_WRITE, HERDR_READ);
      return mk(r.kind, "runtime", r.sub || undefined);
    }
    default:
      // Not read_only by default: only the allowlist in programs.ts is (an unknown program,
      // an interpreter with a payload...: `unclassified`).
      return mk(classifyProgram(prog, words), "other");
  }
}

// ---- command text -> segments --------------------------------------------------

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "ash"]);
/** Programs whose payload this reader does not follow: counted `unclassified`, never a pass. */
const OPAQUE = new Set([
  "ssh",
  "parallel",
  "su",
  "flock",
  "chroot",
  "sg",
  "newgrp",
  "chrt",
  "taskset",
  "nsenter",
  "unshare",
  "systemd-run",
  "runuser",
  // deferred or re-run elsewhere / later: one authorization never covers the payload
  "at",
  "batch",
  "crontab",
  "fswatch",
  // privilege change: the payload is not what this session was authorized to run
  "sudo",
  "doas",
  "source",
  ".",
  "case",
  "function",
  "coproc",
]);
const MAX_DEPTH = 6;

const opaque = (program: string): Segment => ({
  words: [program],
  normalized: [program],
  cls: { kind: "unclassified", category: "other", program },
});

const SHELL_O_SAFE = new Set(["pipefail", "errexit", "nounset"]);

/**
 * Index of the script word after `-c` of a shell invocation; undefined for anything else. An
 * allowlist: only `-c`, `-e`, `-u`, `-x` (alone or bundled), `-o pipefail|errexit|nounset` and
 * `--noprofile`/`--norc` may precede the payload. Startup-file, interactive, login, stdin (`-s`),
 * `-p`, `-O`/`+O`, `--rcfile`/`--init-file` options and script files all run code the payload
 * does not show, so they are not followed.
 */
function shellScript(words: string[]): number | undefined {
  for (let j = 1; j < words.length; j++) {
    const w = words[j];
    if (w === "--noprofile" || w === "--norc") continue;
    if (w === "-o") {
      if (!SHELL_O_SAFE.has(words[j + 1])) return undefined;
      j++;
      continue;
    }
    if (/^-[euxc]+$/.test(w)) {
      const cs = w.split("c").length - 1;
      if (cs > 1) return undefined;
      if (cs === 1) return words[j + 1] === undefined ? undefined : j + 1;
      continue;
    }
    return undefined;
  }
  return undefined;
}

/**
 * The text of a `-c`/`eval` payload made of `toks` (joined by spaces) as the INNER shell reads it.
 * Substitutions are owned by position: one recorded inside a payload word was expanded by the
 * outer shell (unquoted or double-quoted there), runs once there and is analyzed there, so here
 * it is replaced by a variable (a computed program word stays `<dynamic>`). Text that only looks
 * like a substitution (single-quoted or escaped in the outer command) was never recorded, so it
 * stays in the payload and the inner shell analyzes it. Nothing is matched on body text.
 */
function payloadText(toks: Tok[]): { text: string; tainted: boolean } {
  let tainted = false;
  const text = toks.map((t) => {
    let out = "";
    let at = 0;
    const subs = [...t.subs].sort((a, b) => a.from - b.from);
    if (subs.length > 0) tainted = true;
    // Text the OUTER shell expands before the inner one reads it (variables, globs, braces: not
    // quoted away) can bring any shell syntax: the payload as read here is not what runs.
    const inSub = (i: number) => subs.some((s) => i >= s.from && i < s.to);
    for (let i = 0; i < t.text.length && !tainted; i++) {
      if (inSub(i)) continue;
      const c = t.text[i];
      const qc = t.q[i];
      if (c === "$" && (qc === "u" || qc === "d")) {
        if (t.text.startsWith("$((", i)) continue;
        if (/[A-Za-z_0-9{@*#?!$-]/.test(t.text[i + 1] ?? "")) tainted = true;
      } else if (qc === "u" && (c === "*" || c === "?" || c === "[" || c === "{")) tainted = true;
    }
    for (const s of subs) {
      if (s.from < at) continue; // inside a span already replaced
      out += t.text.slice(at, s.from) + "$_baton_outer_sub";
      at = s.to;
    }
    return out + t.text.slice(at);
  }).join(" ");
  return { text, tainted };
}

/** Programs whose verdict does not depend on their options: an expanded word cannot change it. */
const OPTION_BLIND: ReadonlySet<string> = new Set([
  "echo",
  "printf",
  "true",
  "false",
  ":",
  "pwd",
  "cd",
]);

/**
 * True when the shell, not the text, decides this word: a parameter, command or arithmetic
 * expansion, a glob, a brace list or a leading tilde that is not quoted or escaped away. The
 * expanded word is unknown here (assignments earlier on the line do not make it known), so it may
 * be an option such as `--pre=./x`.
 */
function wordExpands(t: Tok): boolean {
  if (t.subs.length > 0) return true;
  for (let i = 0; i < t.text.length; i++) {
    const c = t.text[i];
    const qc = t.q[i];
    if (qc === "u" || qc === "d") {
      if (c === "$" && /[A-Za-z_0-9{@*#?!$(-]/.test(t.text[i + 1] ?? "")) return true;
      if (c === "`") return true;
    }
    if (qc === "u") {
      if (c === "*" || c === "?" || c === "[") return true;
      if (c === "{" && /[,]|\.\./.test(t.text.slice(i))) return true;
      if (c === "~" && i === 0) return true;
    }
  }
  return false;
}

/**
 * A read-only verdict that depends on options is only sound when every word before an explicit
 * `--` is known text. `toks` are the command words (program first), aligned with its words.
 */
function optionsMayExpand(prog: string, toks: Tok[]): boolean {
  if (OPTION_BLIND.has(prog)) return false;
  for (let i = 1; i < toks.length; i++) {
    if (toks[i].text === "--" && !wordExpands(toks[i])) return false;
    if (wordExpands(toks[i])) return true;
  }
  return false;
}

/** A `-c`/`eval`-style payload: analyzed as the inner shell reads it; unclassified when the outer shell shaped it. */
function payloadSegs(toks: Tok[], depth: number, program: string): Segment[] {
  const { text, tainted } = payloadText(toks);
  const segs = inner(text, depth + 1);
  return tainted ? [opaque(program), ...segs] : segs;
}

/**
 * A command that redirects its output to a real path changes state, whatever it runs; one whose
 * redirect target is computed (a substitution or variable) is at best unclassified.
 */
function expand(raw: Tok[], depth: number): Segment[] {
  const segs = expandCore(raw, depth);
  const r = redirectVerdict(raw);
  if (r === "none") return segs;
  const kind: CommandKind = r === "write" ? "state_changing" : "unclassified";
  if (segs.length === 0) {
    return [{
      words: ["<redirect>"],
      normalized: ["<redirect>"],
      cls: { kind, category: "other", program: "<redirect>" },
    }];
  }
  // A state-changing base keeps its own classification (so a printed line still matches it); the
  // redirection is carried on the first such segment and audited as a write of its own.
  const first = segs.findIndex((s) => s.cls.kind === "state_changing");
  if (first >= 0) return segs.map((s, i) => (i === first ? { ...s, redirect: kind } : s));
  return segs.map((s) =>
    kind === "unclassified" && s.cls.kind !== "read_only" ? s : { ...s, cls: { ...s.cls, kind } }
  );
}

/**
 * A segment that may run any number of times (loop body). An authorization
 * covers one execution, and the count is not known here, so anything that is not read-only becomes
 * `unclassified` (R10(a) unknown); a read-only command stays read-only.
 */
function repeated(s: Segment): Segment {
  if (s.cls.kind === "read_only") return s;
  return {
    words: s.words,
    normalized: s.normalized,
    cls: { kind: "unclassified", category: s.cls.category, program: s.cls.program },
  };
}

const XARGS_VALUE: ReadonlySet<string> = new Set([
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
]);

/** `xargs` own options (none writes a file); anything else leaves the segment unclassified. */
const XARGS_FLAGS: FlagSpec = {
  s: "0prtxoi",
  v: "nILPdEsaJ",
  l: "null interactive no-run-if-empty verbose exit open-tty show-limits",
  lv: "max-args max-lines max-procs delimiter eof max-chars arg-file replace process-slot-var",
};

/** `watch`/`entr` own options (none writes a file). */
const REPEATER_FLAGS: Record<string, FlagSpec> = {
  watch: {
    s: "bcdeghpqtxrwm",
    v: "nd",
    l: "beep color no-color errexit chgexit equexit exec precise no-title no-wrap no-rerun " +
      "differences cumulative",
    lv: "interval",
  },
  repeat: {},
  entr: { s: "acdnprsxzH" },
};

/** Programs whose extra stdin arguments cannot change what they do. */
const XARGS_SAFE: ReadonlySet<string> = new Set([
  "echo",
  "printf",
  "cat",
  "ls",
  "wc",
  "head",
  "tail",
  "stat",
  "basename",
  "dirname",
  "realpath",
  "test",
]);
const OUTPUT_FLAG = /^(-o|-O|--out(put)?(=.*)?|--outfile(=.*)?)$/;

/** Programs that repeat, delay or re-run their payload. A non-read-only payload is unclassified. */
const REPEATERS: ReadonlySet<string> = new Set(["watch", "repeat", "entr"]);
const REPEATER_VALUE: Record<string, ReadonlySet<string>> = {
  watch: new Set(["-n", "--interval", "-d"]),
  repeat: new Set(),
  entr: new Set(),
};

/** The payload tokens of a repeater (`watch -n 1 CMD`, `repeat 3 CMD`, `entr CMD`). */
function repeaterPayload(prog: string, toks: Tok[], words: string[]): Tok[] | undefined {
  let i = 1;
  if (prog === "repeat") i = 2;
  else {
    while (i < words.length) {
      const x = words[i];
      if (x === "--") {
        i++;
        break;
      }
      if (!x.startsWith("-") || x === "-") break;
      i += REPEATER_VALUE[prog].has(x) ? 2 : 1;
    }
  }
  const rest = toks.slice(i);
  return rest.length === 0 ? undefined : rest;
}

/**
 * A wrapper's own effect next to its payload's: `time -o FILE` writes FILE (`state_changing`), an
 * option off the wrapper's allowlist is `unclassified`. The payload is classified as before.
 */
function expandCore(raw: Tok[], depth: number): Segment[] {
  const noRedir = dropRedirections(raw);
  const p = peel(noRedir.map((t) => t.text));
  const own: Segment[] = p.owned.map((o) => ({
    words: o.words,
    normalized: normalizeWords(o.words),
    cls: { kind: o.kind, category: "other", program: (o.words[0] ?? "").split("/").pop() ?? "" },
  }));
  const payload = expandPayload(depth, noRedir, p);
  // Loader and program-hook variables (`LD_PRELOAD`, `NODE_OPTIONS`, `PAGER`...) in the env prefix
  // (`VAR=x cmd`, `env VAR=x cmd`) make ANY program load or run code this reader cannot see.
  if (execEnv(p.assigns)) {
    for (const s of payload) s.cls.kind = withHazard(s.cls.kind, true);
  }
  return [...own, ...payload];
}

function expandPayload(depth: number, noRedir: Tok[], p: Peeled): Segment[] {
  if (p.unparsed) return [opaque("env")];
  if (p.bare) {
    // A wrapper with no payload is itself the command: never dropped. One that acts on a running
    // process changes state; a lookup runs nothing; anything else has no known effect.
    const b = p.bare.words;
    const program = (b[0] ?? "").split("/").pop() ?? "";
    const kind: CommandKind = p.bare.lookup
      ? "read_only"
      : p.bare.targets
      ? "state_changing"
      : "unclassified";
    return [{
      words: b,
      normalized: normalizeWords(b),
      cls: { kind, category: "other", program },
    }];
  }
  const words = p.words;
  // A bare `BASH_ENV=file` / `ENV=file` assignment changes what every later shell sources.
  if (words.length === 0) {
    return p.assigns.some((a) => SHELL_STARTUP_ENV.has(a)) ? [opaque("env")] : [];
  }
  const toks = noRedir.slice(noRedir.length - words.length); // peel only drops a prefix
  const prog = words[0].split("/").pop() ?? "";
  // Process-targeting programs: they change a process that is already running.
  if (
    prog === "renice" ||
    ((prog === "taskset" || prog === "chrt") && words.some((w) => /^(-[a-zA-Z]*p|--pid)/.test(w)))
  ) {
    return [{
      words,
      normalized: normalizeWords(words),
      cls: { kind: "state_changing", category: "other", program: prog },
    }];
  }
  if (prog === "for" || prog === "select") return []; // loop header: names and a word list
  if (/[$`]/.test(words[0])) return [opaque("<dynamic>")]; // the program is computed
  if (OPAQUE.has(prog)) return [opaque(prog)];
  if (SHELLS.has(prog)) {
    // BASH_ENV/ENV: the shell sources that file first, whatever the payload says.
    if (p.assigns.some((a) => SHELL_STARTUP_ENV.has(a))) return [opaque(prog)];
    const at = shellScript(words);
    return at === undefined ? [opaque(prog)] : payloadSegs([toks[at]], depth, prog);
  }
  if (prog === "eval") {
    return words.length > 1 ? payloadSegs(toks.slice(1), depth, prog) : [];
  }
  if (prog === "xargs") {
    // Not a transparent wrapper: the payload gets extra arguments from stdin and may run
    // several times, so a printed line never equals what runs. Only a read-only payload passes.
    let i = 1;
    while (i < words.length) {
      const x = words[i];
      if (x === "--") {
        i++;
        break;
      }
      if (!x.startsWith("-") || x === "-") break;
      i += XARGS_VALUE.has(x) ? 2 : 1;
    }
    const payload = words.slice(i);
    if (scanFlags(words.slice(1, i), XARGS_FLAGS) !== "ok") return [opaque("xargs")];
    if (payload.length === 0) return [];
    if (/[$`]/.test(payload[0])) return [opaque("xargs")];
    const base = payload[0].split("/").pop() ?? "";
    if (OPAQUE.has(base) || SHELLS.has(base) || base === "eval" || base === "xargs") {
      return [opaque("xargs")];
    }
    // Extra arguments from stdin can change a payload's effect (`git branch` + `newbranch`), so
    // only programs whose effect cannot depend on added arguments pass, and not with output flags.
    if (!XARGS_SAFE.has(base) || payload.some((w) => OUTPUT_FLAG.test(w))) {
      return [opaque("xargs")];
    }
    const cls = classifyWords(payload);
    if (cls.kind !== "read_only" || optionsMayExpand(base, toks.slice(i))) {
      return [opaque("xargs")];
    }
    return [{ words: payload, normalized: normalizeWords(payload), cls }];
  }
  if (REPEATERS.has(prog)) {
    // Runs its payload over and over (or later, or elsewhere): one authorization never covers it.
    const rest = repeaterPayload(prog, toks, words);
    if (rest === undefined) return [opaque(prog)];
    // `watch` (without -x/--exec) and `entr -s` join the payload words into one string that a shell
    // runs, so metacharacters inside a word (`watch echo 'ok; git push'`) execute. Classify the
    // joined text like `sh -c`; in exec mode the argv runs directly.
    const flags = words.slice(1, words.length - rest.length);
    const execMode = prog === "watch" &&
      flags.some((f) => f === "--exec" || /^-[a-zA-Z]*x/.test(f));
    const shellMode = (prog === "watch" && !execMode) ||
      (prog === "entr" && flags.some((f) => /^-[a-zA-Z]*s/.test(f)));
    const body = shellMode ? payloadSegs(rest, depth, prog) : expand(rest, depth + 1);
    const mine = scanFlags(flags, REPEATER_FLAGS[prog]) === "ok" ? [] : [opaque(prog)];
    return [...mine, ...body.map(repeated)];
  }
  const out: Segment[] = [];
  if (prog === "find") {
    for (let j = 1; j < words.length; j++) {
      if (!["-exec", "-execdir", "-ok", "-okdir"].includes(words[j])) continue;
      let e = j + 1;
      while (e < words.length && words[e] !== ";" && words[e] !== "+") e++;
      // The payload runs once per matched file (or per batch with `+`): like a loop body, it
      // cannot be one authorized execution, so anything not read-only is unclassified.
      out.push(...expand(toks.slice(j + 1, e), depth + 1).map(repeated));
      j = e;
    }
  }
  const cls = classifyWords(words);
  if (cls.kind === "read_only" && optionsMayExpand(prog, toks)) cls.kind = "unclassified";
  // `PAGER=`/`GIT_SSH_COMMAND=`/`EDITOR=`... in the env prefix make git/gh/bd run that program.
  if (["git", "gh", "bd"].includes(prog) && execEnv(p.assigns)) {
    cls.kind = withHazard(cls.kind, true);
  }
  out.unshift({ words, normalized: normalizeWords(words), cls });
  return out;
}

function inner(command: string, depth: number): Segment[] {
  return depth > MAX_DEPTH ? [opaque("<deep>")] : analyzeCommand(command, depth);
}

/**
 * All command segments of a Bash command text, classified. Control structures (`for`/`if`/`while`,
 * `{ }`, `( )`, `!`), wrappers (`env`, `timeout`, `xargs`, `nohup`, `command`, `time`...), shell
 * `-c`, `eval`, `find -exec` and `$(...)`/backtick bodies are followed, so a write inside them is
 * classified like the plain command. What cannot be read is returned as an `unclassified` segment.
 * Every recorded substitution runs in the shell that read this text, exactly once; a `-c` payload
 * word's own (unrecorded) substitutions run in the inner shell and are found when it is analyzed.
 */
export function analyzeCommand(command: string, depth = 0): Segment[] {
  const t = tokenizeFull(command);
  const out: Segment[] = [];
  let loops = 0; // open `for`/`while`/`until`/`select` ... `done`
  let everLooped = false;
  let fed = false;
  for (const raw of t.toks) {
    // Leading keywords of the segment: `while`/`until` and a `for`/`select` head open a loop (its
    // header and condition repeat too); `done` closes one.
    const texts = raw.map((x) => x.text);
    let k = 0;
    while (k < texts.length && KEYWORDS.has(texts[k])) {
      if (texts[k] === "while" || texts[k] === "until") loops++;
      else if (texts[k] === "done" && loops > 0) loops--;
      k++;
    }
    if (texts[k] === "for" || texts[k] === "select") loops++;
    if (loops > 0) everLooped = true;
    const segs = expand(raw, depth);
    // After `yes ... |` (or another endless feeder) a consumer may run once per input line.
    out.push(...(loops > 0 || fed ? segs.map(repeated) : segs));
    const lead = peel(dropRedirections(raw).map((x) => x.text)).words[0];
    if (lead !== undefined && (lead.split("/").pop() ?? "") === "yes") fed = true;
  }
  // Substitution bodies carry no position here: once any loop was seen, they are treated as repeated.
  for (const body of t.subs) {
    const segs = inner(body, depth + 1);
    out.push(...(everLooped ? segs.map(repeated) : segs));
  }
  if (t.unparsed) out.push(opaque("<unparsed>"));
  // Invariant: a non-empty command never analyzes to nothing. What remains here (a comment, an
  // assignment, bare keywords) runs nothing, and says so as an explicit read-only entry.
  if (out.length === 0 && command.trim() !== "") {
    out.push({
      words: ["<noop>"],
      normalized: ["<noop>"],
      cls: { kind: "read_only", category: "other", program: "<noop>" },
    });
  }
  return out;
}
