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
    ["deno lint", ["read_only"]],
    ["deno fmt --check", ["read_only"]],
    ["deno info", ["read_only"]],
    ["deno doc mod.ts", ["read_only"]],
    ["deno --version", ["read_only"]],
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
    ["deno test", ["unclassified"]],
    ["deno test --allow-read", ["unclassified"]],
    ["deno task build", ["unclassified"]],
    ["deno bench", ["unclassified"]],
    ["deno test -A", ["state_changing"]],
    ["deno test --allow-write", ["state_changing"]],
    ["deno test --allow-write=/x", ["state_changing"]],
    ["deno run --allow-run main.ts", ["state_changing"]],
    ["deno task --allow-all build", ["state_changing"]],
    ["deno eval 'x()'", ["unclassified"]],
    ["bash script.sh", ["unclassified"]],
    ["sh ./script.sh", ["unclassified"]],
    ["mytool --do-it", ["unclassified"]],
    ["curl https://example.invalid/x", ["unclassified"]],
    ["awk 'BEGIN{system(\"x\")}'", ["unclassified"]],
    ["awk '{print > \"out\"}' a.txt", ["unclassified"]],
    ["awk -f prog.awk a.txt", ["unclassified"]],
    ["sed -f prog.sed a.txt", ["unclassified"]],
  ]);
});

Deno.test("programs: sed expressions are inspected, attached short options included (fix14)", () => {
  // file output or command execution: state_changing
  table([
    ["sed 's/a/b/w out.txt' a.txt", ["state_changing"]],
    ["sed 's/a/b/e' a.txt", ["state_changing"]],
    ["sed 's/a/b/gw out.txt' a.txt", ["state_changing"]],
    ["sed -e'w out.txt' a.txt", ["state_changing"]],
    ["sed -ew\\ out.txt a.txt", ["state_changing"]],
    ["sed -ee a.txt", ["state_changing"]],
    ["sed -n -e'1w out.txt' a.txt", ["state_changing"]],
    ["sed -ne 'w out.txt' a.txt", ["state_changing"]],
    ["sed --expression='w out.txt' a.txt", ["state_changing"]],
    ["sed --expression 'w out.txt' a.txt", ["state_changing"]],
    ["sed --expr='w out.txt' a.txt", ["state_changing"]],
    ["sed -s 'w out.txt' a.txt b.txt", ["state_changing"]],
    ["sed 'W out.txt' a.txt", ["state_changing"]],
    ["sed '1!w out.txt' a.txt", ["state_changing"]],
    ["sed '/x/{p;w out.txt\n}' a.txt", ["state_changing"]],
    ["sed '$e echo hi' a.txt", ["state_changing"]],
    ["sed -n -e p -e 'w out.txt' a.txt", ["state_changing"]],
    ["sed -i s/a/b/ a.txt", ["state_changing"]],
    ["sed -ni p a.txt", ["state_changing"]],
    ["sed -n -i.bak p a.txt", ["state_changing"]],
    ["sed -Ei s/a/b/ a.txt", ["state_changing"]],
    ["sed --in-place=.bak s/a/b/ a.txt", ["state_changing"]],
  ]);
  // not parseable here: unclassified
  table([
    ["sed -f prog.sed a.txt", ["unclassified"]],
    ["sed -nf prog.sed a.txt", ["unclassified"]],
    ["sed -fprog.sed a.txt", ["unclassified"]],
    ["sed --file=prog.sed a.txt", ["unclassified"]],
    ["sed --file prog.sed a.txt", ["unclassified"]],
    ["sed --frobnicate p a.txt", ["unclassified"]],
    ["sed -Q p a.txt", ["unclassified"]],
    ["sed 'r other.txt' a.txt", ["unclassified"]],
    ["sed 'R other.txt' a.txt", ["unclassified"]],
    ["sed 's/a/b' a.txt", ["unclassified"]],
    ["sed '5Z' a.txt", ["unclassified"]],
  ]);
  // plain text processing stays read_only (a `w` or `e` inside text is not a command)
  table([
    ["sed -n p a.txt", ["read_only"]],
    ["sed -n 'p' a.txt", ["read_only"]],
    ["sed 's/a/b/' a.txt", ["read_only"]],
    ["sed 's/a/b/g;s/c/d/gI' a.txt", ["read_only"]],
    ["sed -n '1,3p' a.txt", ["read_only"]],
    ["sed -n '/w/p' a.txt", ["read_only"]],
    ["sed 's/w/e/g' a.txt", ["read_only"]],
    ["sed 's/a/w out.txt/' a.txt", ["read_only"]],
    ["sed 'y/we/ew/' a.txt", ["read_only"]],
    ["sed -E 's/(a|b)+/x/' a.txt", ["read_only"]],
    ["sed -s -n '$p' a.txt b.txt", ["read_only"]],
    ["sed -ne p a.txt", ["read_only"]],
    ["sed -n -e'1p' a.txt", ["read_only"]],
    ["sed --expression='s/a/b/' a.txt", ["read_only"]],
    ["sed '/x/{s/a/b/;p}' a.txt", ["read_only"]],
    ["sed '/x/d;$!N' a.txt", ["read_only"]],
    ["sed '1i\\\nhello' a.txt", ["read_only"]],
    ["sed 'a hello world' a.txt", ["read_only"]],
    ["sed -n '2{p;q}' a.txt", ["read_only"]],
    ["sed '/start/,/end/p' a.txt", ["read_only"]],
  ]);
});

Deno.test("programs: other allowlisted programs with output flags are state_changing (fix14)", () => {
  table([
    ["sort -o out.txt a.txt", ["state_changing"]],
    ["sort -oout.txt a.txt", ["state_changing"]],
    ["sort -ro out.txt a.txt", ["state_changing"]],
    ["sort --output=out.txt a.txt", ["state_changing"]],
    ["sort --output out.txt a.txt", ["state_changing"]],
    ["sort --out=out.txt a.txt", ["state_changing"]],
    ["sort -n a.txt", ["read_only"]],
    // the rest of a word after a value-taking flag is its value: `-to` is separator `o`, not `-o`
    ["sort -to a.txt", ["read_only"]],
    ["sort -rto a.txt", ["read_only"]],
    ["sort -ko a.txt", ["read_only"]],
    ["sort -nto a.txt", ["read_only"]],
    ["sort -nro out.txt a.txt", ["state_changing"]],
    // the same boundary for tree (-I PATTERN, -P PATTERN) and less (-p PATTERN, -t TAG)
    ["tree -Io .", ["read_only"]],
    ["tree -ao out .", ["state_changing"]],
    ["less -po file", ["read_only"]],
    ["less -to file", ["read_only"]],
    ["less -Oout file", ["state_changing"]],
    ["uniq a.txt out.txt", ["state_changing"]],
    ["uniq -c a.txt out.txt", ["state_changing"]],
    ["uniq -f 1 a.txt", ["read_only"]],
    ["uniq -c a.txt", ["read_only"]],
    ["tee out.txt", ["state_changing"]],
    ["tee -a out.txt", ["state_changing"]],
    ["find . -fprint out.txt", ["state_changing"]],
    ["find . -fprint0 out.txt", ["state_changing"]],
    ["find . -fprintf out.txt %p", ["state_changing"]],
    ["find . -fls out.txt", ["state_changing"]],
    ["find . -delete", ["state_changing"]],
    ["find . -exec rm {} \\;", ["read_only", "unclassified"]],
    ["find . -ok rm {} \\;", ["read_only", "unclassified"]],
    ["find . -okdir rm {} \\;", ["read_only", "unclassified"]],
    ["find . -execdir sed -i s/a/b/ {} +", ["read_only", "unclassified"]],
    ["find . -exec git push {} \\;", ["read_only", "unclassified"]],
    ["find . -exec echo {} \\;", ["read_only", "read_only"]],
    ["tree -o out.txt", ["state_changing"]],
    ["tree -a", ["read_only"]],
    ["less -o log.txt a", ["state_changing"]],
    ["xxd a.bin out.hex", ["state_changing"]],
    ["xxd a.bin", ["read_only"]],
    ["file -C -m magic", ["state_changing"]],
    ["hostname newname", ["state_changing"]],
    ["hostname", ["read_only"]],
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
  // the outer substitution shaped the payload: the invocation is unclassified (fix24)
  assertEquals(kinds(`bash -c "echo $(git push)"`), [
    "unclassified",
    "read_only",
    "state_changing",
  ]);
  // single-quoted: the outer shell does not expand it, the inner one runs it once
  assertEquals(pushes(`bash -c 'echo $(git push)'`), 1);
  // an escaped one is the inner shell's own, next to the outer one
  assertEquals(pushes(`bash -c "echo $(git push) \\$(git push)"`), 2);
  // the output of an outer substitution used as the inner program is not readable
  assertEquals(kinds(`bash -c "$(printf x) arg"`).includes("unclassified"), true);
});
