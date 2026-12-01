// Per-family classifiers for commands with mixed read/write modes. Design rule (spec §3.5, fail
// safe): a command is `read_only` only when it matches an explicit READ-ONLY ALLOWLIST shape
// (subcommand + allowed flags). A known write verb or flag is `state_changing`; everything else is
// `unclassified`. Nothing is read_only by default, so an unknown flag can never hide a mutation.

import type { CommandKind } from "./classify.ts";

export interface FlagSpec {
  /** Flags that change state: win over everything else. */
  write?: string[];
  /** Allowed read flags without a value. */
  read?: string[];
  /** Allowed read flags that take a value (`--f v`, `--f=v`, `-Fv`). */
  value?: string[];
  /** Allowed read flags matched by pattern (`-n5`). */
  readRe?: RegExp[];
}

export interface Scan {
  write: boolean;
  unknown: boolean;
  pos: string[];
  seen: Set<string>;
}

/** Walk the args against a flag allowlist; positionals are collected, flags checked. */
export function scan(args: string[], spec: FlagSpec): Scan {
  const write = new Set(spec.write ?? []);
  const read = new Set(spec.read ?? []);
  const value = new Set(spec.value ?? []);
  const res: Scan = { write: false, unknown: false, pos: [], seen: new Set() };
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === "--") {
      res.pos.push(...args.slice(i + 1));
      break;
    }
    if (!w.startsWith("-") || w === "-") {
      res.pos.push(w);
      continue;
    }
    if (w.startsWith("--")) {
      const name = w.split("=")[0];
      res.seen.add(name);
      if (write.has(name)) res.write = true;
      else if (value.has(name)) {
        if (!w.includes("=")) i++;
      } else if (!read.has(name)) res.unknown = true;
      continue;
    }
    // short flag
    res.seen.add(w);
    if (write.has(w)) {
      res.write = true;
    } else if (value.has(w)) {
      i++;
    } else if (read.has(w) || (spec.readRe ?? []).some((re) => re.test(w))) {
      // allowed as is
    } else if (w.length > 2) {
      const c = "-" + w[1];
      if (write.has(c)) {
        res.write = true;
        res.seen.add(c);
      } else if (value.has(c)) {
        res.seen.add(c); // attached value: `-L50`
      } else {
        for (const ch of w.slice(1)) {
          const f = "-" + ch;
          res.seen.add(f);
          if (write.has(f)) res.write = true;
          else if (!read.has(f)) res.unknown = true;
        }
      }
    } else {
      res.unknown = true;
    }
  }
  return res;
}

const verdict = (s: Scan, readOk: boolean): CommandKind =>
  s.write ? "state_changing" : s.unknown || !readOk ? "unclassified" : "read_only";

// ---- git ----------------------------------------------------------------------

const BRANCH: FlagSpec = {
  write: [
    "--set-upstream-to",
    "-u",
    "--unset-upstream",
    "-d",
    "-D",
    "--delete",
    "-m",
    "-M",
    "--move",
    "-c",
    "-C",
    "--copy",
    "--edit-description",
    "-f",
    "--force",
    "--track",
    "-t",
    "--no-track",
    "--set-upstream",
    "--create-reflog",
    "--recurse-submodules",
  ],
  read: [
    "-a",
    "--all",
    "-r",
    "--remotes",
    "-v",
    "-vv",
    "--verbose",
    "-l",
    "--list",
    "--show-current",
    "-i",
    "--ignore-case",
    "--column",
    "--no-column",
    "--color",
    "--no-color",
    "--no-abbrev",
    "--omit-empty",
    "-q",
    "--quiet",
  ],
  value: [
    "--merged",
    "--no-merged",
    "--contains",
    "--no-contains",
    "--points-at",
    "--sort",
    "--format",
    "--abbrev",
  ],
};

function gitBranch(rest: string[]): CommandKind {
  const s = scan(rest, BRANCH);
  if (s.write) return "state_changing";
  if (s.unknown) return "unclassified";
  const listing = s.seen.has("-l") || s.seen.has("--list") || s.seen.has("--show-current");
  // a bare positional creates a branch
  return s.pos.length > 0 && !listing ? "state_changing" : "read_only";
}

const TAG: FlagSpec = {
  write: [
    "-d",
    "--delete",
    "-a",
    "--annotate",
    "-s",
    "--sign",
    "-f",
    "--force",
    "-m",
    "--message",
    "-F",
    "--file",
    "-u",
    "--local-user",
    "-e",
    "--edit",
    "--cleanup",
  ],
  read: [
    "-l",
    "--list",
    "-n",
    "-i",
    "--ignore-case",
    "--column",
    "--no-column",
    "--color",
    "--no-color",
    "-v",
    "--verify",
    "--omit-empty",
  ],
  value: [
    "--contains",
    "--no-contains",
    "--points-at",
    "--merged",
    "--no-merged",
    "--sort",
    "--format",
  ],
  readRe: [/^-n\d+$/],
};

function gitTag(rest: string[]): CommandKind {
  const s = scan(rest, TAG);
  if (s.write) return "state_changing";
  if (s.unknown) return "unclassified";
  const listing = s.seen.has("-l") || s.seen.has("--list") || s.seen.has("-v") ||
    s.seen.has("--verify");
  return s.pos.length > 0 && !listing ? "state_changing" : "read_only";
}

/** Run `ops` classification: first positional picks the verb, flags are checked per shape. */
function byOp(
  rest: string[],
  flags: FlagSpec,
  readOps: string[],
  writeOps: string[],
  noOp: CommandKind,
): CommandKind {
  const s = scan(rest, { ...flags, write: [...(flags.write ?? [])] });
  const op = s.pos[0];
  if (op === undefined) return s.write ? "state_changing" : s.unknown ? "unclassified" : noOp;
  if (writeOps.includes(op)) return "state_changing";
  if (readOps.includes(op)) return verdict(s, true);
  return s.write ? "state_changing" : "unclassified";
}

function gitRemote(rest: string[]): CommandKind {
  return byOp(
    rest,
    { read: ["-v", "--verbose", "-n", "--push", "--all"] },
    ["show", "get-url"],
    ["add", "remove", "rm", "rename", "set-url", "set-head", "set-branches", "prune", "update"],
    "read_only",
  );
}

const CONFIG: FlagSpec = {
  write: [
    "--unset",
    "--unset-all",
    "--add",
    "--replace-all",
    "-e",
    "--edit",
    "--rename-section",
    "--remove-section",
  ],
  read: [
    "--get",
    "--get-all",
    "--get-regexp",
    "--get-urlmatch",
    "-l",
    "--list",
    "--show-origin",
    "--show-scope",
    "--name-only",
    "-z",
    "--null",
    "--global",
    "--local",
    "--system",
    "--worktree",
    "--includes",
    "--no-includes",
    "--bool",
    "--int",
    "--path",
    "--bool-or-int",
    "--expiry-date",
    "--fixed-value",
  ],
  value: ["--default", "--type", "-f", "--file", "--blob"],
};

function gitConfig(rest: string[]): CommandKind {
  const s = scan(rest, CONFIG);
  if (s.write) return "state_changing";
  const sub = s.pos[0];
  if (["set", "unset", "edit", "rename-section", "remove-section"].includes(sub ?? "")) {
    return "state_changing";
  }
  if (s.unknown) return "unclassified";
  if (sub === "get" || sub === "list") return "read_only";
  const readMode = ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list"]
    .some((f) => s.seen.has(f));
  if (readMode) return "read_only";
  if (s.pos.length >= 2) return "state_changing"; // `git config key value`
  return s.pos.length === 1 ? "read_only" : "unclassified"; // `git config key`
}

function gitStash(rest: string[]): CommandKind {
  const s = scan(rest, { read: [] });
  const op = s.pos[0];
  if (op === undefined || rest[0].startsWith("-")) return "state_changing"; // flags first = push; bare `git stash` (even with push flags) pushes
  if (["push", "save", "pop", "apply", "drop", "clear", "branch", "create", "store"].includes(op)) {
    return "state_changing";
  }
  if (op === "list" || op === "show") {
    const f = scan(rest, {
      read: [
        "--oneline",
        "--stat",
        "-p",
        "--patch",
        "--name-only",
        "--name-status",
        "--include-untracked",
        "--only-untracked",
        "-u",
      ],
    });
    return verdict(f, true);
  }
  return "unclassified";
}

function gitWorktree(rest: string[]): CommandKind {
  return byOp(
    rest,
    { read: ["-v", "--verbose", "--porcelain", "-z"], value: ["--expire"] },
    ["list"],
    ["add", "remove", "move", "prune", "lock", "unlock", "repair"],
    "unclassified",
  );
}

function gitNotes(rest: string[]): CommandKind {
  return byOp(
    rest,
    { read: [], value: ["--ref"] },
    ["list", "show", "get-ref"],
    ["add", "append", "copy", "edit", "merge", "remove", "prune"],
    "read_only", // bare `git notes` lists
  );
}

function gitReflog(rest: string[]): CommandKind {
  const spec: FlagSpec = {
    write: [
      "--expire",
      "--expire-unreachable",
      "--stale-fix",
      "--rewrite",
      "--updateref",
      "--output",
    ],
    read: [
      "--all",
      "--oneline",
      "--abbrev-commit",
      "--no-abbrev-commit",
      "--relative-date",
      "-p",
      "--patch",
      "--stat",
      "--decorate",
      "--no-decorate",
      "--date",
      "--format",
      "--pretty",
    ],
    value: ["-n", "--max-count", "--since", "--until"],
    readRe: [/^-\d+$/, /^-n\d+$/],
  };
  const s = scan(rest, spec);
  const op = s.pos[0];
  if (op === "expire" || op === "delete") return "state_changing";
  if (s.write) return "state_changing";
  return verdict(s, true); // `show`, `exists` or a ref: positionals are read
}

function gitSubmodule(rest: string[]): CommandKind {
  return byOp(
    rest,
    {
      read: ["--cached", "--recursive", "-q", "--quiet", "--files"],
      value: ["--summary-limit", "-n"],
    },
    ["status", "summary"],
    ["add", "init", "update", "deinit", "sync", "absorbgitdirs", "set-url", "set-branch"],
    "read_only", // bare `git submodule` = status
  );
}

function gitSymbolicRef(rest: string[]): CommandKind {
  const s = scan(rest, {
    write: ["-d", "--delete", "-m"],
    read: ["-q", "--quiet", "--short", "--no-short", "--recurse", "--no-recurse"],
  });
  if (s.write || s.pos.length >= 2) return "state_changing";
  return verdict(s, s.pos.length === 1);
}

export const GIT_FAMILIES: Record<string, (rest: string[]) => CommandKind> = {
  branch: gitBranch,
  tag: gitTag,
  remote: gitRemote,
  config: gitConfig,
  stash: gitStash,
  worktree: gitWorktree,
  notes: gitNotes,
  reflog: gitReflog,
  submodule: gitSubmodule,
  "symbolic-ref": gitSymbolicRef,
};

// ---- gh -----------------------------------------------------------------------

export const GH_WRITE: Record<string, string[]> = {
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
    "update-branch",
    "checkout",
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
  // `release download` is state_changing unless it is stdout-only (`-O -`): see classifyGh.
  release: ["create", "delete", "edit", "upload", "delete-asset", "download"],
  extension: ["install", "upgrade", "remove", "create", "exec"],
  attestation: ["download"],
  codespace: ["cp", "ssh", "code", "jupyter", "create", "delete", "edit", "stop", "rebuild"],
  alias: ["set", "delete", "import"],
  config: ["set", "clear-cache"],
  cache: ["delete"],
  "ssh-key": ["add", "delete"],
  "gpg-key": ["add", "delete"],
  repo: [
    "clone",
    "create",
    "delete",
    "edit",
    "fork",
    "rename",
    "archive",
    "unarchive",
    "sync",
    "set-default",
    "deploy-key",
  ],
  workflow: ["run", "enable", "disable"],
  run: ["rerun", "cancel", "delete", "download"],
  label: ["create", "edit", "delete", "clone"],
  secret: ["set", "delete"],
  variable: ["set", "delete"],
  gist: ["create", "edit", "delete", "clone", "rename"],
  auth: ["login", "logout", "refresh", "setup-git", "switch"],
};

/** Read-only shapes: `gh <group> <op>` pairs allowed with the read flags below. */
const GH_READ: Record<string, string[]> = {
  pr: ["view", "list", "diff", "checks", "status"],
  issue: ["view", "list", "status"],
  release: ["view", "list"],
  repo: ["view", "list"],
  run: ["view", "list", "watch"],
  workflow: ["view", "list"],
  label: ["list"],
  secret: ["list"],
  variable: ["list", "get"],
  gist: ["view", "list"],
  auth: ["status"],
};

const GH_VALUE = [
  "-R",
  "--repo",
  "--hostname",
  "--json",
  "-q",
  "--jq",
  "-t",
  "--template",
  "-s",
  "--state",
  "-L",
  "--limit",
  "-A",
  "--author",
  "-a",
  "--assignee",
  "-l",
  "--label",
  "-S",
  "--search",
  "-B",
  "--base",
  "-H",
  "--head",
  "-m",
  "--milestone",
  "--app",
  "--mention",
  "--color",
  "-i",
  "--interval",
  "-j",
  "--job",
  "--attempt",
  "-b",
  "--branch",
  "-e",
  "--event",
  "-u",
  "--user",
  "--status",
  "-c",
  "--commit",
  "-D",
  "--dir",
  "-p",
  "--pattern",
  "-O",
  "--output",
  "--ref",
  "--visibility",
  "--language",
  "--topic",
  "-w",
  "--workflow",
];
const GH_READ_FLAGS: FlagSpec = {
  // file-output flags (`-O f`, `-D dir`): a download is never a read
  write: ["-O", "--output", "-D", "--dir"],
  read: [
    "--web",
    "--comments",
    "--patch",
    "--name-only",
    "--watch",
    "--exit-status",
    "--required",
    "--fail-fast",
    "--log",
    "--log-failed",
    "-v",
    "--verbose",
    "--all",
    "--draft",
    "--archived",
    "--no-archived",
    "--fork",
    "--source",
    "--archive",
    "--no-color",
    "--paginate",
    "--show-secrets",
  ],
  value: GH_VALUE,
};

export function classifyGh(args: string[]): { kind: CommandKind; sub?: string } {
  // Positionals for the group and op: flags and their values do not count.
  const valueSet = new Set(GH_VALUE);
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w.startsWith("-")) {
      if (valueSet.has(w)) i++;
      continue;
    }
    pos.push(w);
  }
  const [g, op] = pos;
  if (g === undefined) {
    const ok = args.every((a) => ["--version", "--help", "-h"].includes(a));
    return { kind: ok ? "read_only" : "unclassified" };
  }
  const sub = `${g} ${op ?? ""}`.trim();
  if (g === "status" || g === "search") return { kind: "read_only", sub };
  if (g === "release" && op === "download") {
    // stdout-only form (`-O -`, `--output -`, `--output=-`): nothing is written locally
    const rest: string[] = [];
    let toStdout = false;
    for (let i = 0; i < args.length; i++) {
      const w = args[i];
      if ((w === "-O" || w === "--output") && args[i + 1] === "-") {
        toStdout = true;
        i++;
      } else if (w === "-O-" || w === "--output=-") toStdout = true;
      else rest.push(w);
    }
    // `--dir`/`-D` would be ignored with stdout output, but keep them write-flagged anyway
    return { kind: toStdout ? verdict(scan(rest, GH_READ_FLAGS), true) : "state_changing", sub };
  }
  if (op !== undefined && GH_WRITE[g]?.includes(op)) return { kind: "state_changing", sub };
  if (op !== undefined && GH_READ[g]?.includes(op)) {
    return { kind: verdict(scan(args, GH_READ_FLAGS), true), sub };
  }
  return { kind: "unclassified", sub };
}

// ---- gh api -------------------------------------------------------------------

/**
 * The operation type of a GraphQL document, looked up at the document's top level only (strings,
 * comments and selection sets are skipped). `mutation` -> "mutation", `query`/`{...}` -> "query",
 * anything else (subscription, fragment-only, empty) -> "unknown".
 */
export function graphqlOperation(text: string): "mutation" | "query" | "unknown" {
  let clean = "";
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith('"""', i)) {
      const e = text.indexOf('"""', i + 3);
      i = e < 0 ? text.length : e + 2;
      clean += " ";
    } else if (text[i] === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      clean += " ";
    } else if (text[i] === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      clean += "\n";
    } else clean += text[i];
  }
  let depth = 0;
  let defStart = true;
  let sawQuery = false;
  let sawMutation = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === "{" || c === "(" || c === "[") {
      if (depth === 0 && defStart && c === "{") sawQuery = true; // shorthand query
      if (depth === 0) defStart = false;
      depth++;
    } else if (c === "}" || c === ")" || c === "]") {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && c === "}") defStart = true;
    } else if (depth === 0 && defStart && /[A-Za-z_]/.test(c)) {
      let e = i;
      while (e < clean.length && /\w/.test(clean[e])) e++;
      const word = clean.slice(i, e);
      if (word === "mutation") sawMutation = true;
      else if (word === "query") sawQuery = true;
      defStart = false;
      i = e - 1;
    }
  }
  return sawMutation ? "mutation" : sawQuery ? "query" : "unknown";
}

const API_VALUE = [
  "-X",
  "--method",
  "-H",
  "--header",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--hostname",
  "--cache",
  "-p",
  "--preview",
];
const API_READ = ["--paginate", "--slurp", "--silent", "-i", "--include", "--verbose"];
const API_PARAM = ["-f", "-F", "--field", "--raw-field"];

export function classifyGhApi(args: string[]): CommandKind {
  let method = "";
  let hasBody = false;
  let hasInput = false;
  let unknown = false;
  let endpoint: string | undefined;
  let query: string | undefined; // literal query text, when determinable
  let queryParam = false;
  const param = (flag: string, v: string) => {
    hasBody = true;
    if (v.startsWith("query=")) {
      queryParam = true;
      const text = v.slice(6);
      query = (flag === "-F" || flag === "--field") && text.startsWith("@") ? undefined : text;
    }
  };
  for (let j = 0; j < args.length; j++) {
    const w = args[j];
    if (w === "--") {
      endpoint ??= args[j + 1];
      break;
    }
    if (w === "-X" || w === "--method") method = (args[++j] ?? "").toUpperCase();
    else if (w.startsWith("--method=")) method = w.slice(9).toUpperCase();
    else if (w.startsWith("-X")) method = w.slice(2).replace(/^=/, "").toUpperCase();
    else if (API_PARAM.includes(w)) param(w, args[++j] ?? "");
    else if (/^--(field|raw-field)=/.test(w)) param(w.split("=")[0], w.slice(w.indexOf("=") + 1));
    else if (/^-[fF]./.test(w)) param(w.slice(0, 2), w.slice(2));
    else if (w === "--input") {
      hasInput = true;
      j++;
    } else if (w.startsWith("--input=")) hasInput = true;
    else if (API_VALUE.includes(w)) j++;
    else if (/^--(header|jq|template|hostname|cache|preview)=/.test(w)) continue;
    else if (API_READ.includes(w)) continue;
    else if (w.startsWith("-")) unknown = true; // e.g. a cluster such as `-iXPOST`
    else endpoint ??= w;
  }
  const hasMethod = method !== "";
  if (/^\/?graphql$/.test(endpoint ?? "")) {
    if (hasMethod && !["GET", "HEAD", "POST"].includes(method)) return "state_changing";
    if (queryParam && query !== undefined) {
      const op = graphqlOperation(query);
      if (op === "mutation") return "state_changing";
      if (op === "query" && !hasInput && !unknown) return "read_only";
    }
    return "unclassified"; // query from a file, variables only, --input, subscription...
  }
  const write = (hasMethod && method !== "GET" && method !== "HEAD") ||
    (!hasMethod && (hasBody || hasInput));
  return write ? "state_changing" : unknown ? "unclassified" : "read_only";
}

// ---- bd -----------------------------------------------------------------------

const BD_FLAGS: FlagSpec = {
  write: ["-o", "--output"], // `bd export -o f` writes a file
  read: [
    "--json",
    "--no-daemon",
    "--readonly",
    "--verbose",
    "-v",
    "--quiet",
    "-q",
    "--sandbox",
    "--allow-stale",
    "--no-auto-flush",
    "--no-auto-import",
    "--all",
    "--long",
    "--reverse",
    "--unassigned",
    "--no-assignee",
    "--no-pager",
    "--pretty",
    "--tree",
    "--flat",
    "--deferred",
    "--overdue",
    "--no-labels",
    "--refs",
  ],
  value: [
    "--db",
    "--actor",
    "--beads-dir",
    "--state-dir",
    "--status",
    "-s",
    "--assignee",
    "-a",
    "--label",
    "-l",
    "--label-any",
    "--type",
    "-t",
    "--priority",
    "-p",
    "--limit",
    "-n",
    "--sort",
    "--parent",
    "--id",
    "--ids",
    "--format",
    "--title",
    "--title-contains",
    "--desc-contains",
    "--notes-contains",
    "--created-after",
    "--created-before",
    "--updated-after",
    "--updated-before",
    "--priority-min",
    "--priority-max",
  ],
};

export function bdVerdict(
  args: string[],
  write: Set<string>,
  read: Set<string>,
  groups: Record<string, { write: string[]; read: string[] }>,
): { kind: CommandKind; sub?: string } {
  const s = scan(args, BD_FLAGS);
  const sub = s.pos[0];
  if (sub === undefined) return { kind: verdict(s, true) };
  const g = groups[sub];
  if (g) {
    const op = s.pos[1];
    if (op !== undefined && g.write.includes(op)) {
      return { kind: "state_changing", sub: `${sub} ${op}` };
    }
    if (op !== undefined && g.read.includes(op)) return { kind: verdict(s, true), sub };
    return { kind: "unclassified", sub }; // e.g. `bd comments <id>`: not in the table
  }
  if (write.has(sub)) return { kind: "state_changing", sub };
  if (read.has(sub)) return { kind: verdict(s, true), sub };
  return { kind: "unclassified", sub };
}

// ---- herdr --------------------------------------------------------------------

const HERDR_FLAGS: FlagSpec = {
  write: ["-o", "--output", "--out", "--file"],
  read: ["--json", "--all", "--raw", "--strip-ansi", "--no-color"],
  value: ["--lines", "--source", "--pane", "--tab", "--workspace", "--format", "--match"],
};

export function herdrVerdict(
  args: string[],
  groups: Set<string>,
  write: Set<string>,
  read: Set<string>,
): { kind: CommandKind; sub?: string } {
  const s = scan(args, HERDR_FLAGS);
  const pos = s.pos;
  const op = pos[1] ?? pos[0];
  // `sub` is stored by the audit: only fixed words (a group name and the verb), never a handle,
  // label or text argument.
  const sub = groups.has(pos[0] ?? "") && pos[1] ? `${pos[0]} ${pos[1]}` : op;
  if (op && write.has(op)) return { kind: "state_changing", sub };
  if (op && read.has(op)) return { kind: verdict(s, true), sub };
  return { kind: "unclassified", sub };
}
