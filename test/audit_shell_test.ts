// Classifier regressions: gh api attached flags, backslash-newline continuation, heredoc lexical
// context, and the fail-safe rule (what the reader does not understand is `unclassified`).
import { assert, assertEquals } from "./deps.ts";
import { analyzeCommand, normalizePrinted } from "../src/audit/classify.ts";

const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);
const has = (cmd: string, kind: string) => kinds(cmd).includes(kind as never);

Deno.test("gh api: attached and separate request flags are read alike", () => {
  const state = [
    "gh api repos/o/r/issues -X POST",
    "gh api repos/o/r/issues -XPOST",
    "gh api repos/o/r/issues --method POST",
    "gh api repos/o/r/issues --method=POST",
    "gh api repos/o/r/issues --method=delete",
    "gh api repos/o/r/issues -f k=v",
    "gh api repos/o/r/issues -fk=v",
    "gh api repos/o/r/issues -F k=v",
    "gh api repos/o/r/issues -Fk=v",
    "gh api repos/o/r/issues --field=k=v",
    "gh api repos/o/r/issues --raw-field=body=x",
    "gh api repos/o/r/issues --input=body.json",
    "gh api repos/o/r/issues --input body.json",
  ];
  for (const c of state) assertEquals(kinds(c), ["state_changing"], c);
  const read = [
    "gh api repos/o/r/issues",
    "gh api repos/o/r/issues --method=GET",
    "gh api repos/o/r/issues -XGET",
    "gh api repos/o/r/issues -H 'Accept: -f x'",
    "gh api repos/o/r/issues --jq .name",
  ];
  for (const c of read) assertEquals(kinds(c), ["read_only"], c);
  // a short-flag cluster that may hide a method or parameter is not read
  assertEquals(kinds("gh api repos/o/r/issues -iXPOST"), ["unclassified"]);
});

Deno.test("line continuation: removed (no character, no word break), also inside double quotes", () => {
  assertEquals(normalizePrinted("git push \\\norigin main"), ["git", "push", "origin", "main"]);
  assertEquals(normalizePrinted("git pu\\\nsh origin main"), ["git", "push", "origin", "main"]);
  assertEquals(normalizePrinted('git push "ori\\\ngin" main'), ["git", "push", "origin", "main"]);
  // inside single quotes the backslash and newline are literal
  assertEquals(normalizePrinted("echo 'a\\\nb'"), ["echo", "a\\\nb"]);
  assertEquals(kinds("git \\\npush origin main"), ["state_changing"]);
});

Deno.test("heredoc: only a real heredoc operator starts one", () => {
  // a comment is not a heredoc: the following lines are commands
  assertEquals(kinds("# <<true\ngit push\ntrue"), ["state_changing", "read_only"]);
  assertEquals(kinds("echo x # <<EOF\ngit push\nEOF"), [
    "read_only",
    "state_changing",
    "unclassified", // `EOF` is an unknown program, no longer read_only by default
  ]);
  // quoted `<<`
  assertEquals(kinds("echo '<<EOF'\ngit push\nEOF"), [
    "read_only",
    "state_changing",
    "unclassified",
  ]);
  assertEquals(kinds('echo "<<EOF"\ngit push\nEOF'), [
    "read_only",
    "state_changing",
    "unclassified",
  ]);
  // arithmetic and here-strings
  assertEquals(kinds("echo $((1<<2))\ngit push"), ["read_only", "state_changing"]);
  assertEquals(kinds("x=$((1<<2)); git push"), ["state_changing"]);
  assertEquals(kinds("cat <<<EOF\ngit push\nEOF"), [
    "read_only",
    "state_changing",
    "unclassified",
  ]);
  assertEquals(kinds("cat <<< 'x'\ngit push"), ["read_only", "state_changing"]);
  assertEquals(kinds("echo ${x//<</y}\ngit push"), ["read_only", "state_changing"]);
  assert(!has("echo $((1<<2))", "unclassified"));
  // a real heredoc still hides its body, and a push after it is seen
  assertEquals(kinds("cat <<EOF\ngit push\nEOF\ngit status"), ["read_only", "read_only"]);
  assertEquals(kinds("cat <<'EOF'\ngit push\nEOF\ngit push"), ["read_only", "state_changing"]);
  assertEquals(kinds("cat <<-EOF\n\tbody\n\tEOF\nbd close t-1"), ["read_only", "state_changing"]);
  // a heredoc inside a command substitution inside quotes
  assertEquals(
    kinds("git commit -m \"$(cat <<'EOF'\nbd close t-1\nEOF\n)\""),
    ["state_changing", "read_only"],
  );
});

Deno.test("fail-safe: a construct the reader does not understand is unclassified", () => {
  for (
    const c of [
      "cat <<EOF\nno terminator",
      "cat <<EOF",
      "cat <<",
      "cat <<'EOF\nx",
      "echo 'unterminated",
      "echo $'a\\'b'",
      'echo $"x"',
      "echo $[1+2]",
      "echo ${x:-oops",
      "echo $(git push",
      "echo $((1+2",
    ]
  ) {
    assert(has(c, "unclassified"), c);
  }
  // an unreadable heredoc does not drop the lines after it from the audit
  assert(has("cat <<EOF\ngit push\n", "state_changing"));
  // `$(...)` inside `${...}` and arithmetic is still followed
  assert(has("echo ${x:-$(git push)}", "state_changing"));
  assert(has("echo $(( $(git push; echo 1) + 1 ))", "state_changing"));
  assertEquals(kinds("echo ${x:-a b}"), ["read_only"]);
});

Deno.test("wrapper with no payload is classified itself, never dropped", () => {
  // acts on a running process: state changing
  for (
    const c of [
      "ionice -c 3 -p 1234",
      "ionice -p 1234",
      "ionice --pid 1234",
      "ionice -P 1234",
      "ionice -u 1000",
      "nohup ionice -c 3 -p 1234",
      "taskset -p 0x1 1234",
      "chrt -p 10 1234",
      "renice -n 5 -p 1234",
    ]
  ) {
    assertEquals(kinds(c), ["state_changing"], c);
  }
  // no payload and no known effect: unclassified (not zero segments)
  for (
    const c of ["timeout 5", "nice", "nice -n 5", "nohup", "setsid", "env", "time", "stdbuf -o0"]
  ) {
    assertEquals(kinds(c), ["unclassified"], c);
  }
  // a lookup runs nothing, but is still reported
  assertEquals(kinds("command -v git"), ["read_only"]);
  // a wrapper WITH a payload is unchanged
  assertEquals(kinds("ionice -c 3 git status"), ["read_only"]);
  assert(has("timeout 5 git push", "state_changing"));
});

Deno.test("invariant: a non-empty command always yields at least one segment", () => {
  for (
    const c of [
      "ionice -c 3 -p 1234",
      "timeout 5",
      "nice",
      "FOO=bar",
      "# just a comment",
      "done",
      "then",
      "!",
      "{",
      "for x in a b",
      "command -v ls",
      "time",
      "env -u FOO",
      "taskset -p 0x1 1234",
      "FOO=1 nohup",
      "git status",
      "echo hi",
    ]
  ) {
    assert(analyzeCommand(c).length >= 1, c);
  }
  assertEquals(analyzeCommand("   ").length, 0);
  assertEquals(analyzeCommand("").length, 0);
});
