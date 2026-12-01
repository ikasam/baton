// Constructs that can execute uninspected code are never a read-only pass: an outer expansion
// inside a -c/eval payload, an option/config/env that makes a read-only git/gh/bd verb run a
// program, and a shell invocation with startup-file, interactive or script-file forms.

import { assertEquals } from "./deps.ts";
import { analyzeCommand } from "../src/audit/classify.ts";

const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);
const worst = (cmd: string) => {
  const k = kinds(cmd);
  return k.includes("state_changing")
    ? "state_changing"
    : k.includes("unclassified")
    ? "unclassified"
    : "read_only";
};

function table(rows: [string, "read_only" | "unclassified" | "state_changing"][]) {
  for (const [cmd, want] of rows) assertEquals(worst(cmd), want, cmd);
}

Deno.test("exec: an outer expansion inside a -c/eval payload makes the invocation unclassified", () => {
  table([
    [`bash -c "echo $(printf 'ok; touch /tmp/out')"`, "unclassified"],
    ['bash -c "echo `printf x`"', "unclassified"],
    [`bash -c "echo $X"`, "unclassified"],
    [`bash -c "echo \${X}"`, "unclassified"],
    [`bash -c "echo $1"`, "unclassified"],
    [`sh -c echo*`, "unclassified"],
    [`sh -c {echo,hi}`, "unclassified"],
    [`eval echo $X`, "unclassified"],
    [`watch "echo $X"`, "unclassified"],
    // negatives: nothing the outer shell expands
    [`bash -c "echo hi"`, "read_only"],
    [`bash -c 'echo $X'`, "read_only"],
    [`bash -c "echo \\$X"`, "read_only"],
    [`bash -c "echo $((1+1))"`, "read_only"],
    [`eval 'echo hi'`, "read_only"],
  ]);
  // the substitution's own segments are still reported
  assertEquals(
    kinds(`bash -c "echo $(touch /tmp/out)"`).includes("state_changing"),
    true,
  );
});

Deno.test("exec: git options and config that run a program are never read-only", () => {
  table([
    ["git grep --open-files-in-pager=sh needle", "unclassified"],
    ["git grep --open-files-in-pager needle", "unclassified"],
    ["git grep --open-files needle", "unclassified"],
    ["git grep -Osh needle", "unclassified"],
    ["git grep -O needle", "unclassified"],
    ["git grep -nO needle", "unclassified"],
    ["git -c core.pager=sh log", "unclassified"],
    ["git -ccore.sshCommand=x log", "unclassified"],
    ["git -c alias.log='!touch x' log", "unclassified"],
    ["git --config-env=core.pager=P log", "unclassified"],
    ["git --config-env core.pager=P log", "unclassified"],
    ["git --exec-path=/x log", "unclassified"],
    ["git diff --ext-diff", "unclassified"],
    ["git show --textconv HEAD", "unclassified"],
    ["git log --pager=sh", "unclassified"],
    ["git ls-remote --upload-pack=x origin", "unclassified"],
    ["git ls-remote --exec=x origin", "unclassified"],
    ["git -c core.pager=sh push", "state_changing"],
    // negatives
    ["git grep needle", "read_only"],
    ["git grep -c needle", "read_only"],
    ["git log -1", "read_only"],
    ["git -C dir log -1", "read_only"],
    ["git diff --no-ext-diff", "read_only"],
    ["git grep needle -- -O", "read_only"],
  ]);
});

Deno.test("exec: gh and bd options and env that run a program", () => {
  table([
    ["gh pr view 1 --web", "unclassified"],
    ["gh pr view 1 -w", "unclassified"],
    ["gh pr view 1 --editor", "unclassified"],
    ["gh pr merge 1 --web", "state_changing"],
    ["bd list --pager=sh", "unclassified"],
    ["bd show x --editor=vi", "unclassified"],
    ["GIT_PAGER=sh git log", "unclassified"],
    ["GIT_SSH_COMMAND=x git ls-remote origin", "unclassified"],
    ["PAGER=sh git log", "unclassified"],
    ["env EDITOR=x git log", "unclassified"],
    ["GH_PAGER=sh gh pr list", "unclassified"],
    ["BD_EDITOR=x bd list", "unclassified"],
    ["GIT_PAGER=sh git push", "state_changing"],
    // negatives
    ["gh pr view 1", "read_only"],
    ["gh pr list -L 5", "read_only"],
    ["bd list", "read_only"],
    ["FOO=1 git log -1", "read_only"],
  ]);
});

Deno.test("exec: shell invocations follow only -c/-e/-u/-x/-o and never run startup files or scripts", () => {
  table([
    ["bash --rcfile x -c 'echo hi'", "unclassified"],
    ["bash --init-file x -c 'echo hi'", "unclassified"],
    ["bash -i -c 'echo hi'", "unclassified"],
    ["bash -l -c 'echo hi'", "unclassified"],
    ["bash --login -c 'echo hi'", "unclassified"],
    ["bash -lc 'echo hi'", "unclassified"],
    ["bash -s", "unclassified"],
    ["bash -p -c 'echo hi'", "unclassified"],
    ["bash -O extglob -c 'echo hi'", "unclassified"],
    ["bash +O extglob -c 'echo hi'", "unclassified"],
    ["bash -o posix -c 'echo hi'", "unclassified"],
    ["bash script.sh", "unclassified"],
    ["BASH_ENV=/x bash -c 'echo hi'", "unclassified"],
    ["ENV=/x sh -c 'echo hi'", "unclassified"],
    ["env BASH_ENV=/x bash -c 'echo hi'", "unclassified"],
    ["BASH_ENV=/x", "unclassified"],
    // the allowed forms are followed into the payload
    ["bash -c 'echo hi'", "read_only"],
    ["bash -e -c 'echo hi'", "read_only"],
    ["bash -euxc 'echo hi'", "read_only"],
    ["bash -o pipefail -c 'echo hi'", "read_only"],
    ["bash --noprofile -c 'echo hi'", "read_only"],
    ["bash -c 'git push'", "state_changing"],
    ["zsh -c 'git push'", "state_changing"],
  ]);
});
