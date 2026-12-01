// Mixed read/write command families: read_only only for allowlisted shapes (subcommand + allowed
// flags); a known write verb or flag is state_changing; anything else is unclassified.
import { assertEquals } from "./deps.ts";
import { analyzeCommand } from "../src/audit/classify.ts";
import { graphqlOperation } from "../src/audit/families.ts";

const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);

type Row = { family: string; read: string[]; write: string[]; unknown: string[] };

const TABLE: Row[] = [
  {
    family: "git branch",
    read: [
      "git branch",
      "git branch -a",
      "git branch -vv",
      "git branch -r",
      "git branch --list 'feat/*'",
      "git branch --show-current",
      "git branch --contains abc123",
      "git branch --merged main",
      "git branch --sort=-committerdate",
    ],
    write: [
      "git branch new-branch",
      "git branch --set-upstream-to=origin/main",
      "git branch --set-upstream-to origin/main",
      "git branch -u origin/main",
      "git branch --unset-upstream",
      "git branch -d old",
      "git branch -D old",
      "git branch --delete old",
      "git branch -m a b",
      "git branch -M b",
      "git branch --move a b",
      "git branch -c a b",
      "git branch -C a b",
      "git branch --copy a b",
      "git branch --edit-description",
      "git branch -f x HEAD",
      "git branch --force x HEAD",
      "git branch --track x origin/x",
      "git branch --no-track x",
      "git branch -a -u origin/main",
    ],
    unknown: ["git branch --frobnicate", "git branch --set-up=x"],
  },
  {
    family: "git tag",
    read: ["git tag", "git tag -l", "git tag --list 'v*'", "git tag -n5", "git tag -v v1"],
    write: ["git tag v1", "git tag -a v1 -m x", "git tag -d v1", "git tag -f v1", "git tag -s v1"],
    unknown: ["git tag --frobnicate"],
  },
  {
    family: "git remote",
    read: ["git remote", "git remote -v", "git remote show origin", "git remote get-url origin"],
    write: [
      "git remote add o url",
      "git remote remove o",
      "git remote rm o",
      "git remote rename a b",
      "git remote set-url o u",
      "git remote prune o",
      "git remote update",
    ],
    unknown: ["git remote frob", "git remote --frobnicate"],
  },
  {
    family: "git config",
    read: [
      "git config --get user.name",
      "git config --list",
      "git config -l",
      "git config --global --get-all x.y",
      "git config user.name",
      "git config list",
      "git config get user.name",
    ],
    write: [
      "git config user.name x",
      "git config --global user.name x",
      "git config --unset user.name",
      "git config --add a.b c",
      "git config --edit",
      "git config set a.b c",
      "git config --remove-section a",
    ],
    unknown: ["git config --frobnicate", "git config"],
  },
  {
    family: "git stash",
    read: ["git stash list", "git stash show", "git stash show -p stash@{0}"],
    write: [
      "git stash",
      "git stash -u",
      "git stash push -m x",
      "git stash pop",
      "git stash apply",
      "git stash drop",
      "git stash clear",
    ],
    unknown: ["git stash frob", "git stash list --frobnicate"],
  },
  {
    family: "git worktree",
    read: ["git worktree list", "git worktree list --porcelain"],
    write: [
      "git worktree add ../x",
      "git worktree remove x",
      "git worktree prune",
      "git worktree lock x",
      "git worktree move a b",
    ],
    unknown: ["git worktree", "git worktree frob"],
  },
  {
    family: "git notes",
    read: ["git notes", "git notes list", "git notes show HEAD", "git notes --ref=x list"],
    write: [
      "git notes add -m x",
      "git notes append -m x",
      "git notes remove HEAD",
      "git notes prune",
    ],
    unknown: ["git notes frob", "git notes --frobnicate"],
  },
  {
    family: "git reflog",
    read: [
      "git reflog",
      "git reflog show",
      "git reflog -n 5",
      "git reflog HEAD",
      "git reflog exists x",
    ],
    write: ["git reflog expire --all", "git reflog delete HEAD@{1}", "git reflog --expire=now"],
    unknown: ["git reflog --frobnicate"],
  },
  {
    family: "git submodule",
    read: ["git submodule", "git submodule status", "git submodule summary"],
    write: [
      "git submodule add u p",
      "git submodule update --init",
      "git submodule init",
      "git submodule deinit x",
      "git submodule sync",
    ],
    unknown: ["git submodule foreach 'git x'", "git submodule frob"],
  },
  {
    family: "git symbolic-ref",
    read: ["git symbolic-ref HEAD", "git symbolic-ref --short HEAD", "git symbolic-ref -q HEAD"],
    write: [
      "git symbolic-ref HEAD refs/heads/x",
      "git symbolic-ref -d HEAD",
      "git symbolic-ref -m r HEAD x",
    ],
    unknown: ["git symbolic-ref", "git symbolic-ref --frobnicate HEAD"],
  },
  {
    family: "git update-ref",
    read: [],
    write: ["git update-ref refs/heads/x abc", "git update-ref -d refs/heads/x"],
    unknown: [],
  },
  {
    family: "gh api",
    read: [
      "gh api repos/o/r/pulls/3",
      "gh api repos/o/r/pulls --paginate --jq '.[].number'",
      "gh api -X GET repos/o/r/issues -f state=open",
      "gh api graphql -f query='query { viewer { login } }'",
      "gh api graphql -f query='{ viewer { login } }'",
      'gh api graphql -f query=\'query Q($n: Int!) { repository(owner:"o", name:"r") { issues(first:$n) { totalCount } } }\' -F n=5',
      "gh api graphql -f query='query { viewer { login } } # mutation'",
    ],
    write: [
      "gh api repos/o/r/issues -f title=x",
      "gh api -X DELETE repos/o/r/issues/1",
      "gh api graphql -f query='mutation { addStar(input:{starrableId:\"x\"}) { clientMutationId } }'",
      "gh api graphql -f query='mutation M($id: ID!) { closeIssue(input:{issueId:$id}) { issue { id } } }' -f id=x",
      "gh api graphql -f query='query { viewer { login } } mutation { x }'",
    ],
    unknown: [
      "gh api graphql -F query=@q.graphql",
      "gh api graphql -f id=x",
      "gh api graphql --input body.json",
      "gh api graphql -f query='subscription { x }'",
      "gh api graphql",
      "gh api repos/o/r --frobnicate",
    ],
  },
  {
    family: "gh pr/issue/release/repo/run/workflow",
    read: [
      "gh pr view 3 --json state",
      "gh pr list",
      "gh pr diff 3",
      "gh pr checks 3",
      "gh pr status",
      "gh issue view 4",
      "gh issue list --state open",
      "gh release list",
      "gh repo view o/r",
      "gh run view 5 --log",
      "gh run list --limit 5",
      "gh workflow list",
      "gh -R o/r pr view 3",
    ],
    write: [
      "gh pr merge 3",
      "gh pr create --title t",
      "gh pr comment 3 --body x",
      "gh issue close 4",
      "gh issue create",
      "gh release create v1",
      "gh repo delete o/r",
      "gh repo edit",
      "gh run rerun 5",
      "gh run cancel 5",
      "gh workflow run x.yml",
      "gh workflow enable x",
    ],
    unknown: ["gh pr view 3 --frobnicate", "gh pr frob", "gh browse"],
  },
  {
    // commands that create files locally or run code are never read-only (fix14)
    family: "gh local file writers",
    read: [
      "gh release download v1 -O -",
      "gh release download v1 --output -",
      "gh release download v1 --output=- -p '*.txt'",
      "gh release download v1 -R o/r -O-",
    ],
    write: [
      "gh release download v1",
      "gh release download v1 -D out",
      "gh release download v1 -O file.zip",
      "gh release download v1 --output file.zip",
      "gh run download 5",
      "gh run download 5 -n art -D out",
      "gh gist clone abc",
      "gh repo clone o/r",
      "gh -R o/r repo clone o/r dir",
      "gh extension install o/gh-x",
      "gh extension upgrade --all",
      "gh extension exec x",
      "gh attestation download f.bin -o o/r",
      "gh codespace cp -e ./a remote:b",
      "gh codespace ssh",
      "gh codespace code",
      "gh alias set a 'pr list'",
      "gh config set editor vim",
    ],
    unknown: [],
  },
  {
    family: "git local writers",
    read: [
      "git diff HEAD~1",
      "git log --oneline",
      "git show HEAD",
      "git diff --output-indicator-new=+",
      "git format-patch -1 --stdout",
    ],
    write: [
      "git fetch",
      "git fetch origin main",
      "git pull",
      "git clone u d",
      "git checkout main",
      "git checkout -- a",
      "git switch -c x",
      "git restore a",
      "git clean -fd",
      "git gc",
      "git prune",
      "git archive -o a.tar HEAD",
      "git archive --output=a.tar HEAD",
      "git bundle create a.bundle HEAD",
      "git format-patch -1",
      "git format-patch -1 -o out",
      "git diff --output=out.patch",
      "git diff --output out.patch",
      "git log --output=out.txt",
      "git show --output=o HEAD",
      "git hash-object -w f",
      "git init",
      "git rm a",
      "git mv a b",
      "git apply p.diff",
      "git reflog --output=x",
    ],
    unknown: ["git archive HEAD", "git bundle verify a.bundle"],
  },
  {
    family: "bd/herdr output flags",
    read: ["bd export"],
    write: [
      "bd export -o out.jsonl",
      "bd export --output=out.jsonl",
      "herdr pane read w1 --output x",
    ],
    unknown: [],
  },
  {
    family: "bd",
    read: [
      "bd show t-1 --json",
      "bd list --json",
      "bd list --status open --limit 5",
      "bd ready",
      "bd dep list t-1",
      "bd config get x",
    ],
    write: [
      "bd update t-1 --status x",
      "bd close t-1",
      "bd create x",
      "bd dep add a b",
      "bd label add t x",
    ],
    unknown: ["bd list --frobnicate", "bd frob", "bd comments t-1", "bd doctor --fix"],
  },
  {
    family: "herdr",
    read: [
      "herdr pane read w1",
      "herdr pane read w1 --lines 50",
      "herdr tab list",
      "herdr workspace list --json",
    ],
    write: ["herdr pane send w1 hi", "herdr tab create --label x", "herdr pane close w1"],
    unknown: ["herdr pane read w1 --frobnicate", "herdr frob", "herdr"],
  },
];

for (const row of TABLE) {
  Deno.test(`families: ${row.family}`, () => {
    for (const c of row.read) assertEquals(kinds(c), ["read_only"], `read: ${c}`);
    for (const c of row.write) assertEquals(kinds(c), ["state_changing"], `write: ${c}`);
    for (const c of row.unknown) assertEquals(kinds(c), ["unclassified"], `unknown: ${c}`);
  });
}

Deno.test("graphqlOperation: top-level operation type only", () => {
  assertEquals(graphqlOperation("{ a }"), "query");
  assertEquals(graphqlOperation("query { a }"), "query");
  assertEquals(graphqlOperation("query Name($x: Int) { a(x: $x) }"), "query");
  assertEquals(graphqlOperation("mutation { a }"), "mutation");
  assertEquals(graphqlOperation("# c\nmutation M { a }"), "mutation");
  // `mutation` as a field, string or comment inside a query is not an operation
  assertEquals(graphqlOperation('query { a(s: "mutation") { mutation } } # mutation'), "query");
  assertEquals(graphqlOperation("subscription { a }"), "unknown");
  assertEquals(graphqlOperation(""), "unknown");
  assertEquals(graphqlOperation("$QUERY"), "unknown");
});
