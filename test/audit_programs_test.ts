// Synthetic fixtures only. Programs outside the baton/bd/git/gh/herdr families are `read_only`
// only from an explicit allowlist; known writers are `state_changing`; everything else (an unknown
// program, an interpreter with a payload) is `unclassified`. Output redirections to a real path
// make a command `state_changing`.

import { assertEquals } from "./deps.ts";
import { analyzeCommand } from "../src/audit/classify.ts";

const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);

function table(rows: [string, string[]][]) {
  for (const [cmd, want] of rows) assertEquals(kinds(cmd), want, cmd);
}

Deno.test("programs: the read-only allowlist is read_only", () => {
  table([
    ["ls -la", ["read_only"]],
    ["cat a.txt", ["read_only"]],
    ["head -n 3 a.txt", ["read_only"]],
    ["tail -f a.log", ["read_only"]],
    ["wc -l a.txt", ["read_only"]],
    ["grep -rn foo src", ["read_only"]],
    ["rg foo", ["read_only"]],
    ["sort a.txt", ["read_only"]],
    ["uniq a.txt", ["read_only"]],
    ["cut -d, -f1 a.csv", ["read_only"]],
    ["tr a b", ["read_only"]],
    ["jq .a x.json", ["read_only"]],
    ["echo hi", ["read_only"]],
    ["printf '%s' hi", ["read_only"]],
    ["pwd", ["read_only"]],
    ["date +%s", ["read_only"]],
    ["true", ["read_only"]],
    ["false", ["read_only"]],
    ["test -f a", ["read_only"]],
    ["[ -f a ]", ["read_only"]],
    ["stat a", ["read_only"]],
    ["file a", ["read_only"]],
    ["which git", ["read_only"]],
    ["basename a/b", ["read_only"]],
    ["dirname a/b", ["read_only"]],
    ["realpath a", ["read_only"]],
    ["diff a b", ["read_only"]],
    ["find . -name '*.ts'", ["read_only"]],
    ["sed -n 1,3p a.txt", ["read_only"]],
    ["sed -e s/a/b/g a.txt", ["read_only"]],
    ["awk '{print $1}' a.txt", ["read_only"]],
    ["awk -F, '{print $2}' a.csv", ["read_only"]],
    ["deno check main.ts", ["read_only"]],
    ["deno test", ["read_only"]],
    ["deno lint", ["read_only"]],
    ["deno fmt --check", ["read_only"]],
    ["git log --oneline", ["read_only"]],
  ]);
});

Deno.test("programs: known writers are state_changing", () => {
  table([
    ["rm -rf build", ["state_changing"]],
    ["mv a b", ["state_changing"]],
    ["cp a b", ["state_changing"]],
    ["tee out.txt", ["state_changing"]],
    ["dd if=a of=b", ["state_changing"]],
    ["chmod +x a", ["state_changing"]],
    ["chown u a", ["state_changing"]],
    ["ln -s a b", ["state_changing"]],
    ["mkdir d", ["state_changing"]],
    ["touch a", ["state_changing"]],
    ["truncate -s 0 a", ["state_changing"]],
    ["wget https://example.invalid/x", ["state_changing"]],
    ["curl -X POST https://example.invalid/x", ["state_changing"]],
    ["curl -XPUT https://example.invalid/x", ["state_changing"]],
    ["curl --request DELETE https://example.invalid/x", ["state_changing"]],
    ["curl -d a=b https://example.invalid/x", ["state_changing"]],
    ["curl --data-raw a=b https://example.invalid/x", ["state_changing"]],
    ["curl -F f=@a https://example.invalid/x", ["state_changing"]],
    ["curl -T a https://example.invalid/x", ["state_changing"]],
    ["curl -o out https://example.invalid/x", ["state_changing"]],
    ["sed -i s/a/b/ a.txt", ["state_changing"]],
    ["sed -i.bak s/a/b/ a.txt", ["state_changing"]],
    ["sed --in-place s/a/b/ a.txt", ["state_changing"]],
    ["sort -o out.txt a.txt", ["state_changing"]],
    ["find . -delete", ["state_changing"]],
    ["deno fmt", ["state_changing"]],
    ["date -s 2026-01-01", ["state_changing"]],
  ]);
});

Deno.test("programs: unknown programs and interpreters with a payload are unclassified", () => {
  table([
    ["python3 -c 'print(1)'", ["unclassified"]],
    ["python script.py", ["unclassified"]],
    ["node -e 'x()'", ["unclassified"]],
    ["node script.js", ["unclassified"]],
    ["perl -e 'x'", ["unclassified"]],
    ["ruby -e 'x'", ["unclassified"]],
    ["php script.php", ["unclassified"]],
    ["lua script.lua", ["unclassified"]],
    ["deno run main.ts", ["unclassified"]],
    ["deno eval 'x()'", ["unclassified"]],
    ["bash script.sh", ["unclassified"]],
    ["sh ./script.sh", ["unclassified"]],
    ["mytool --do-it", ["unclassified"]],
    ["curl https://example.invalid/x", ["unclassified"]],
    ["awk 'BEGIN{system(\"x\")}'", ["unclassified"]],
    ["awk '{print > \"out\"}' a.txt", ["unclassified"]],
    ["awk -f prog.awk a.txt", ["unclassified"]],
    ["sed -f prog.sed a.txt", ["unclassified"]],
    ["sed 's/a/b/w out.txt' a.txt", ["unclassified"]],
    ["sed 's/a/b/e' a.txt", ["unclassified"]],
  ]);
});

Deno.test("programs: an output redirection to a real path is state_changing", () => {
  table([
    ["echo hi > out.txt", ["state_changing"]],
    ["echo hi >out.txt", ["state_changing"]],
    ["echo hi >> out.txt", ["state_changing"]],
    ["echo hi >| out.txt", ["state_changing"]],
    ["echo hi &> out.txt", ["state_changing"]],
    ["echo hi &>> out.txt", ["state_changing"]],
    ["cat a 2> err.txt", ["state_changing"]],
    ["cat a <> rw.txt", ["state_changing"]],
    ["ls > out.txt", ["state_changing"]],
    ["mytool > out.txt", ["state_changing"]],
    ["> out.txt", ["state_changing"]],
    ["bash -c 'echo hi' > out.txt", ["state_changing"]],
  ]);
  // not writes: /dev/null, /dev/stderr, /dev/stdout, fd duplications, input redirection
  table([
    ["echo hi > /dev/null", ["read_only"]],
    ["echo hi >/dev/null 2>&1", ["read_only"]],
    ["echo hi 1>&2", ["read_only"]],
    ["echo hi >&2", ["read_only"]],
    ["echo hi 2> /dev/stderr", ["read_only"]],
    ["echo hi > /dev/stdout", ["read_only"]],
    ["echo hi &> /dev/null", ["read_only"]],
    ["cat < a.txt", ["read_only"]],
  ]);
});

Deno.test("programs: an unknown program in a pipeline stays visible", () => {
  assertEquals(kinds("cat a | mytool | wc -l"), ["read_only", "unclassified", "read_only"]);
});

Deno.test("nested shell: a substitution in a double-quoted -c payload is analyzed once", () => {
  const pushes = (cmd: string) =>
    analyzeCommand(cmd).filter((s) => s.cls.program === "git" && s.cls.sub === "push").length;
  assertEquals(pushes(`bash -c "echo $(git push)"`), 1);
  assertEquals(pushes('bash -c "echo `git push`"'), 1);
  assertEquals(pushes(`sh -c "echo $(git push); echo done"`), 1);
  assertEquals(pushes(`eval "echo $(git push)"`), 1);
  assertEquals(kinds(`bash -c "echo $(git push)"`), ["read_only", "state_changing"]);
  // single-quoted: the outer shell does not expand it, the inner one runs it once
  assertEquals(pushes(`bash -c 'echo $(git push)'`), 1);
  // an escaped one is the inner shell's own, next to the outer one
  assertEquals(pushes(`bash -c "echo $(git push) \\$(git push)"`), 2);
  // the output of an outer substitution used as the inner program is not readable
  assertEquals(kinds(`bash -c "$(printf x) arg"`).includes("unclassified"), true);
});
