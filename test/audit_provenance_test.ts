// Synthetic fixtures only. The tokenizer keeps lexical provenance (quoting per character, source
// offsets, substitutions with positions), so redirections and substitution ownership are decided
// from tokens, not from bare words or body text.

import { assertEquals } from "./deps.ts";
import { analyzeCommand } from "../src/audit/classify.ts";
import { quoting, tokenizeFull } from "../src/audit/shell.ts";

const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);
const pushes = (cmd: string) =>
  analyzeCommand(cmd).filter((s) => s.cls.program === "git" && s.cls.sub === "push").length;

function table(rows: [string, string[]][]) {
  for (const [cmd, want] of rows) assertEquals(kinds(cmd), want, cmd);
}

Deno.test("tokens: quoting per character and source offsets", () => {
  const cmd = `echo ok>out.txt "a>b" 'c'd \\> x`;
  const t = tokenizeFull(cmd);
  assertEquals(t.segs, [["echo", "ok", ">out.txt", "a>b", "cd", ">", "x"]]);
  const toks = t.toks[0];
  assertEquals(toks.map((k) => quoting(k)), [
    "unquoted",
    "unquoted",
    "unquoted",
    "double",
    "mixed",
    "escaped",
    "unquoted",
  ]);
  assertEquals(toks.map((k) => k.redir?.op), [
    undefined,
    undefined,
    ">",
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  assertEquals(t.src.slice(toks[2].start, toks[2].end), ">out.txt");
  assertEquals(t.src.slice(toks[3].start, toks[3].end), '"a>b"');
});

Deno.test("tokens: a substitution carries its position and word range", () => {
  const cmd = "bash -c 'echo $(git push)'; echo $(git push)";
  const t = tokenizeFull(cmd);
  assertEquals(t.subs, ["git push"]); // the single-quoted one is not the outer shell's
  assertEquals(t.subRefs.length, 1);
  const r = t.subRefs[0];
  assertEquals(t.src.slice(r.start, r.end), "$(git push)");
  assertEquals(r.start > cmd.indexOf(";"), true);
  const w = t.toks[1][1];
  assertEquals(w.text.slice(r.from, r.to), "$(git push)");
});

Deno.test("redirections: unquoted operators write, with or without spaces", () => {
  table([
    ["echo ok>out.txt", ["state_changing"]],
    ["cmd 2>err.log", ["state_changing"]],
    ["echo ok 2>err.log", ["state_changing"]],
    ["echo ok >>f", ["state_changing"]],
    ["echo ok>>f", ["state_changing"]],
    ["echo ok &>f", ["state_changing"]],
    ["echo ok &>>f", ["state_changing"]],
    ["echo ok >|f", ["state_changing"]],
    ["echo ok <>f", ["state_changing"]],
    ["echo ok>'out.txt'", ["state_changing"]],
    ["echo ok >&out.txt", ["state_changing"]],
    ["echo a2>f", ["state_changing"]], // `a2` is a word, not an fd number
  ]);
});

Deno.test("redirections: quoted or escaped operators are text", () => {
  table([
    ["printf '%s\\n' '>out.txt'", ["read_only"]],
    [`echo "a>b"`, ["read_only"]],
    ["echo a\\>b", ["read_only"]],
    ["echo a\\>out.txt", ["read_only"]],
    [`echo 'a>b' "c>>d"`, ["read_only"]],
    ["echo '2>f'", ["read_only"]],
    ["echo a '>' b", ["read_only"]],
  ]);
});

Deno.test("redirections: /dev sinks, fd duplication and input stay non-writing", () => {
  table([
    ["echo ok>/dev/null", ["read_only"]],
    ["echo ok 2>/dev/null", ["read_only"]],
    ["echo ok >/dev/stderr", ["read_only"]],
    ["echo ok >/dev/stdout", ["read_only"]],
    ["echo ok 2>&1", ["read_only"]],
    ["echo ok >&2", ["read_only"]],
    ["echo ok 2>&-", ["read_only"]],
    ["echo ok >/dev/null 2>&1", ["read_only"]],
    ["cat<a.txt", ["read_only"]],
    ["cat <<<hello", ["read_only"]],
  ]);
});

Deno.test("redirections: a computed target is unclassified", () => {
  table([
    [`echo hi > "$OUT"`, ["unclassified"]],
    ["echo hi >$OUT", ["unclassified"]],
    ["echo hi > ${OUT}", ["unclassified"]],
    [`echo hi >"$(printf f)"`, ["unclassified", "read_only"]], // the substitution `printf f` itself reads only
    ["echo hi > '$OUT'", ["state_changing"]], // single-quoted: the literal file `$OUT`
    ["echo hi > \\$OUT", ["state_changing"]],
    ["rm x > $OUT", ["state_changing"]], // already a writer
  ]);
});

Deno.test("substitutions: ownership by position, per payload", () => {
  // two pushes: the inner shell's own and the outer shell's
  assertEquals(pushes(`bash -c 'echo $(git push)'; echo $(git push)`), 2);
  assertEquals(pushes(`echo $(git push); bash -c 'echo $(git push)'`), 2);
  assertEquals(pushes(`bash -c 'echo $(git push)' && bash -c 'echo $(git push)'`), 2);
  // the outer one is counted once, the single-quoted one once
  assertEquals(pushes(`bash -c "echo $(git push)"; bash -c 'echo $(git push)'`), 2);
  assertEquals(pushes(`eval 'echo $(git push)'; echo $(git push)`), 2);
  // double-quoted: the outer shell executes it
  assertEquals(pushes(`echo "$(git push)"`), 1);
  assertEquals(pushes(`bash -c "echo $(git push)"`), 1);
  // single-quoted, not inside a shell payload: does not execute at all
  assertEquals(pushes(`echo '$(git push)'`), 0);
  assertEquals(pushes("echo '`git push`'"), 0);
  assertEquals(pushes(`echo \\$(git push)`), 0);
  // the same body text in two places is still two executions
  assertEquals(pushes(`echo $(git push) $(git push)`), 2);
});
