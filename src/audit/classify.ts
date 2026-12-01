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
}
import {
  arithEnd,
  dropRedirections,
  peel,
  scanBacktick,
  scanParen,
  tokenize,
  tokenizeFull,
} from "./shell.ts";
import { bdVerdict, classifyGh, classifyGhApi, GIT_FAMILIES, herdrVerdict } from "./families.ts";
import { classifyProgram, hasWriteRedirect } from "./programs.ts";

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
    out.push(w);
  }
  return out;
}

/** Tokens of a printed command line, normalized the same way as a run one. */
export function normalizePrinted(line: string): string[] {
  const seg = tokenize(line)[0] ?? [];
  return normalizeWords(peel(dropRedirections(seg)).words);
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
]);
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
  "fetch",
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
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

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

const BATON_SELF = new Set(["next", "done", "task", "tick", "audit"]);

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
      return mk(r.kind, "task_store", r.sub);
    }
    case "git": {
      const i = firstNonOption(words, 1, GIT_VALUE_OPTS);
      if (i < 0) return mk("read_only", "git");
      const sub = words[i];
      const rest = words.slice(i + 1);
      if (GIT_WRITE.has(sub)) return mk("state_changing", "git", sub);
      if (GIT_READ.has(sub)) return mk("read_only", "git", sub);
      const fam = GIT_FAMILIES[sub];
      if (fam) return mk(fam(rest), "git", sub);
      return mk("unclassified", "git", sub); // add, checkout, switch, restore, mv, rm, clean...
    }
    case "gh": {
      const args = words.slice(1);
      const apiAt = args.findIndex((w) => !w.startsWith("-"));
      if (apiAt >= 0 && args[apiAt] === "api") {
        return mk(classifyGhApi(args.slice(apiAt + 1)), "gh", "api");
      }
      const r = classifyGh(args);
      return mk(r.kind, "gh", r.sub);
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

/** The script text after `-c` of a shell invocation; undefined when it runs a file or stdin. */
function shellScript(words: string[]): string | undefined {
  for (let j = 1; j < words.length; j++) {
    const w = words[j];
    if (w === "--") return undefined;
    if (w === "-o" || w === "+o" || w === "--rcfile" || w === "--init-file") {
      j++;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(w)) {
      if (w.includes("c")) return words[j + 1];
      continue;
    }
    if (w.startsWith("-") || w.startsWith("+")) continue;
    return undefined; // a script file
  }
  return undefined;
}

/**
 * Remove from a `-c`/`eval` payload the `$(...)`/backtick spans that the OUTER shell already
 * expanded (and that `pool` holds, as a multiset): they run once, in the outer shell, and are
 * analyzed there. The inner shell sees their output, modeled as a variable so a computed program
 * word stays `<dynamic>`.
 */
function stripOuterSubs(script: string, pool: string[]): string {
  if (pool.length === 0) return script;
  let out = "";
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    if (c === "\\") {
      out += script.slice(i, i + 2);
      i++;
      continue;
    }
    let s: { body: string; end: number; ok: boolean } | undefined;
    if (c === "$" && script[i + 1] === "(" && arithEnd(script, i) < 0) s = scanParen(script, i + 2);
    else if (c === "`") s = scanBacktick(script, i + 1);
    if (s && s.ok) {
      const at = pool.indexOf(s.body);
      if (at >= 0) {
        pool.splice(at, 1);
        out += "$_baton_outer_sub";
        i = s.end;
        continue;
      }
    }
    out += c;
  }
  return out;
}

/** A command that redirects its output to a real path changes state, whatever it runs. */
function expand(raw: string[], depth: number, pool: string[]): Segment[] {
  const segs = expandCore(raw, depth, pool);
  if (!hasWriteRedirect(raw)) return segs;
  if (segs.length === 0) {
    return [{
      words: ["<redirect>"],
      normalized: ["<redirect>"],
      cls: { kind: "state_changing", category: "other", program: "<redirect>" },
    }];
  }
  return segs.map((s) =>
    s.cls.kind === "state_changing" ? s : { ...s, cls: { ...s.cls, kind: "state_changing" } }
  );
}

function expandCore(raw: string[], depth: number, pool: string[]): Segment[] {
  const p = peel(dropRedirections(raw));
  if (p.unparsed) return [opaque("env")];
  const words = p.words;
  if (words.length === 0) return [];
  const prog = words[0].split("/").pop() ?? "";
  if (prog === "for" || prog === "select") return []; // loop header: names and a word list
  if (/[$`]/.test(words[0])) return [opaque("<dynamic>")]; // the program is computed
  if (OPAQUE.has(prog)) return [opaque(prog)];
  if (SHELLS.has(prog)) {
    const script = shellScript(words);
    return script === undefined ? [opaque(prog)] : inner(stripOuterSubs(script, pool), depth + 1);
  }
  if (prog === "eval") {
    return words.length > 1 ? inner(stripOuterSubs(words.slice(1).join(" "), pool), depth + 1) : [];
  }
  const out: Segment[] = [];
  if (prog === "find") {
    for (let j = 1; j < words.length; j++) {
      if (!["-exec", "-execdir", "-ok", "-okdir"].includes(words[j])) continue;
      let e = j + 1;
      while (e < words.length && words[e] !== ";" && words[e] !== "+") e++;
      out.push(...expand(words.slice(j + 1, e), depth + 1, pool));
      j = e;
    }
  }
  out.unshift({ words, normalized: normalizeWords(words), cls: classifyWords(words) });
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
 */
export function analyzeCommand(command: string, depth = 0): Segment[] {
  const t = tokenizeFull(command);
  const out: Segment[] = [];
  const pool = [...t.subs]; // substitutions the outer shell runs, consumed by `-c`/eval payloads
  for (const raw of t.segs) out.push(...expand(raw, depth, pool));
  for (const body of t.subs) out.push(...inner(body, depth + 1));
  if (t.unparsed) out.push(opaque("<unparsed>"));
  return out;
}
