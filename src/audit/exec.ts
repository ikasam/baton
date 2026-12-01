// Options and environment that make an otherwise read-only git/gh/bd verb run an external program
// (a pager, an editor, a browser, an ssh or upload-pack command, a diff driver, an alias...). The
// verb table says what the verb does by itself; these forms hand control to code this reader
// cannot see, so the invocation is never better than `unclassified` (`state_changing` stays so).

import type { CommandKind } from "./classify.ts";

/** Long options that name a program to run (git, gh, bd), matched by unique-prefix too. */
const EXEC_LONG = [
  "--open-files-in-pager",
  "--pager",
  "--editor",
  "--ext-diff",
  "--textconv",
  "--upload-pack",
  "--receive-pack",
  "--exec",
  "--exec-path",
  "--config-env",
  "--ssh-command",
  "--web",
];

/** git parses unique abbreviations of long options, so `--open-files` is `--open-files-in-pager`. */
function matchesLong(word: string): boolean {
  if (!word.startsWith("--")) return false;
  const name = word.split("=", 1)[0];
  if (name.length < 4) return false;
  return EXEC_LONG.some((l) => l.startsWith(name));
}

/** Environment names that point a program at another program (or make it load code). */
const EXEC_ENV =
  /^(GIT_.*|PAGER|MANPAGER|LESS.*|EDITOR|VISUAL|BROWSER|GH_(PAGER|EDITOR|BROWSER|CONFIG_DIR)|BD_(PAGER|EDITOR|BROWSER)|BEADS_(PAGER|EDITOR)|SSH_ASKPASS|LD_.*|DYLD_.*|GCONV_PATH|NODE_OPTIONS|PYTHONSTARTUP|PYTHONPATH|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|BASH_ENV|ENV|PROMPT_COMMAND|LESSOPEN|LESSCLOSE)$/;

/** Startup-file variables of a shell: it sources the named file before running anything. */
export const SHELL_STARTUP_ENV: ReadonlySet<string> = new Set(["BASH_ENV", "ENV"]);

/** An assignment in the env prefix that can make the command run another program. */
export function execEnv(assigns: string[]): boolean {
  return assigns.some((a) => EXEC_ENV.test(a));
}

/** An argument of git/gh/bd (after the program word) that can run an external program. */
export function execArgs(prog: string, args: string[]): boolean {
  if (prog !== "git" && prog !== "gh" && prog !== "bd") return false;
  for (const a of args) {
    if (a === "--") break; // pathspecs and revisions follow
    if (matchesLong(a)) return true;
    if (a.startsWith("--")) continue;
    if (!a.startsWith("-")) continue;
    // git: `-O[cmd]` (also inside a bundle: `-nOless`); gh: `-w` (browser), `-e` (editor)
    if (prog === "git" && /^-[A-Za-z0-9]*O/.test(a)) return true;
    if (prog === "gh" && /^-[A-Za-z]*[we][A-Za-z]*$/.test(a)) return true;
  }
  return false;
}

/**
 * git options BEFORE the subcommand: `-c name=value` (also attached) and `--config-env` inject
 * configuration (core.pager, core.sshCommand, alias.*, diff.external, credential.helper...).
 */
export function gitGlobalExec(globals: string[]): boolean {
  return globals.some((a) => a === "-c" || /^-c./.test(a) || matchesLong(a));
}

/** The kind with an exec hazard applied: a known writer stays a writer, anything else is unknown. */
export function withHazard(kind: CommandKind, hazard: boolean): CommandKind {
  return hazard && kind !== "state_changing" ? "unclassified" : kind;
}
