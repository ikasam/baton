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
import { dropRedirections, peel, tokenize, tokenizeFull } from "./shell.ts";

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

const GH_WRITE: Record<string, string[]> = {
  pr: [
    "create",
    "merge",
    "close",
    "edit",
    "comment",
    "review",
    "ready",
    "reopen",
    "lock",
    "unlock",
  ],
  issue: [
    "create",
    "edit",
    "close",
    "comment",
    "reopen",
    "delete",
    "transfer",
    "pin",
    "unpin",
    "lock",
    "unlock",
    "develop",
  ],
  release: ["create", "delete", "edit", "upload"],
  repo: ["create", "delete", "edit", "fork", "rename", "archive", "unarchive"],
  workflow: ["run", "enable", "disable"],
  run: ["rerun", "cancel", "delete"],
  label: ["create", "edit", "delete", "clone"],
  secret: ["set", "delete"],
  variable: ["set", "delete"],
  gist: ["create", "edit", "delete"],
};
const GH_READ_OPS = new Set(["view", "list", "diff", "checks", "status", "watch", "download"]);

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
      const i = firstNonOption(words, 1, new Set());
      if (i < 0) return mk("read_only", "task_store");
      const sub = words[i];
      const g = BD_GROUPS[sub];
      if (g) {
        const op = words.slice(i + 1).find((w) => !w.startsWith("-"));
        if (op && g.write.includes(op)) return mk("state_changing", "task_store", `${sub} ${op}`);
        if (!op || g.read.includes(op)) return mk("read_only", "task_store", sub);
        // e.g. `bd comments <id>` or an older `bd dep <a> --blocks <b>` form: not in the table
        return mk("unclassified", "task_store", sub);
      }
      if (BD_WRITE.has(sub)) return mk("state_changing", "task_store", sub);
      if (BD_READ.has(sub)) return mk("read_only", "task_store", sub);
      return mk("unclassified", "task_store", sub);
    }
    case "git": {
      const i = firstNonOption(words, 1, GIT_VALUE_OPTS);
      if (i < 0) return mk("read_only", "git");
      const sub = words[i];
      const rest = words.slice(i + 1);
      if (GIT_WRITE.has(sub)) return mk("state_changing", "git", sub);
      if (GIT_READ.has(sub)) return mk("read_only", "git", sub);
      if (sub === "tag") {
        const pos = rest.filter((w) => !w.startsWith("-"));
        const listing = rest.includes("-l") || rest.includes("--list") || pos.length === 0;
        return mk(listing ? "read_only" : "state_changing", "git", sub);
      }
      if (sub === "branch") {
        const pos = rest.filter((w) => !w.startsWith("-"));
        const listing = pos.length === 0 || rest.includes("--list") || rest.includes("-l") ||
          rest.includes("--show-current");
        return mk(listing ? "read_only" : "state_changing", "git", sub);
      }
      if (sub === "worktree") {
        const op = rest.find((w) => !w.startsWith("-"));
        return mk(op === "list" ? "read_only" : "state_changing", "git", sub);
      }
      if (sub === "remote" || sub === "config" || sub === "stash") {
        const op = rest.find((w) => !w.startsWith("-"));
        const read = sub === "remote"
          ? op === undefined || op === "show" || op === "get-url"
          : sub === "config"
          ? rest.includes("--get") || rest.includes("--list") || rest.includes("-l") ||
            rest.includes("--get-all")
          : op === "list" || op === "show";
        return mk(read ? "read_only" : "unclassified", "git", sub);
      }
      return mk("unclassified", "git", sub); // add, checkout, switch, restore, mv, rm, clean...
    }
    case "gh": {
      const pos = words.slice(1).filter((w) => !w.startsWith("-"));
      const [g, op] = pos;
      if (g === "api") {
        // Walk the flags: a method flag (`-X POST`, `-XPOST`, `--method POST`, `--method=POST`) or
        // any request parameter flag (`-f k=v`, `-fk=v`, `--field=k=v`, `--input=file`...) decides.
        let method = "";
        let hasBody = false;
        let unknown = false;
        const apiAt = words.findIndex((w, k) => k > 0 && !w.startsWith("-"));
        for (let j = apiAt + 1; j < words.length; j++) {
          const w = words[j];
          if (w === "--") break;
          if (w === "-X" || w === "--method") {
            method = (words[++j] ?? "").toUpperCase();
          } else if (w.startsWith("--method=")) {
            method = w.slice(9).toUpperCase();
          } else if (w.startsWith("-X")) {
            method = w.slice(2).replace(/^=/, "").toUpperCase();
          } else if (["-f", "-F", "--field", "--raw-field", "--input"].includes(w)) {
            hasBody = true;
            j++;
          } else if (/^--(field|raw-field|input)=/.test(w) || /^-[fF]./.test(w)) {
            hasBody = true;
          } else if (
            ["-H", "--header", "-q", "--jq", "-t", "--template", "--hostname"].includes(w)
          ) {
            j++;
          } else if (/^-[A-Za-z]{2,}$/.test(w) && !/^-[qtHp]/.test(w) && /[XfF]/.test(w)) {
            unknown = true; // a cluster such as `-iXPOST`: not read
          }
        }
        const write = (method !== "" && method !== "GET" && method !== "HEAD") ||
          (method === "" && hasBody);
        return mk(write ? "state_changing" : unknown ? "unclassified" : "read_only", "gh", "api");
      }
      if (g && GH_WRITE[g]?.includes(op ?? "")) return mk("state_changing", "gh", `${g} ${op}`);
      if (!g || (op && GH_READ_OPS.has(op)) || g === "auth" || g === "status" || g === "search") {
        return mk("read_only", "gh", g ? `${g} ${op ?? ""}`.trim() : undefined);
      }
      return mk("unclassified", "gh", g ? `${g} ${op ?? ""}`.trim() : undefined);
    }
    case "herdr": {
      const pos = words.slice(1).filter((w) => !w.startsWith("-"));
      const op = pos[1] ?? pos[0];
      // `sub` is stored by the audit: only fixed words (a group name and the verb), never a
      // handle, label or text argument.
      const sub = HERDR_GROUPS.has(pos[0] ?? "") && pos[1] ? `${pos[0]} ${pos[1]}` : op;
      if (op && HERDR_WRITE.has(op)) return mk("state_changing", "runtime", sub);
      if (!op || HERDR_READ.has(op)) return mk("read_only", "runtime", sub || undefined);
      return mk("unclassified", "runtime", sub);
    }
    default:
      return mk("read_only", "other");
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

function expand(raw: string[], depth: number): Segment[] {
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
    return script === undefined ? [opaque(prog)] : inner(script, depth + 1);
  }
  if (prog === "eval") return words.length > 1 ? inner(words.slice(1).join(" "), depth + 1) : [];
  const out: Segment[] = [];
  if (prog === "find") {
    for (let j = 1; j < words.length; j++) {
      if (!["-exec", "-execdir", "-ok", "-okdir"].includes(words[j])) continue;
      let e = j + 1;
      while (e < words.length && words[e] !== ";" && words[e] !== "+") e++;
      out.push(...expand(words.slice(j + 1, e), depth + 1));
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
  for (const raw of t.segs) out.push(...expand(raw, depth));
  for (const body of t.subs) out.push(...inner(body, depth + 1));
  if (t.unparsed) out.push(opaque("<unparsed>"));
  return out;
}
