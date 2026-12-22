// Fixtures are synthetic: they follow the key structure of real Claude Code transcripts (type,
// timestamp, message.content blocks, isMeta, origin.kind) with invented content.

import { assert, assertEquals } from "./deps.ts";
import {
  auditCommand,
  AuditStore,
  handledCommandOf,
  type HashedTurn,
  matchProvenance,
  runAudit,
} from "../src/audit/audit.ts";
import { analyzeCommand } from "../src/audit/classify.ts";
import { textHash } from "../src/audit/hash.ts";
import { claudeTranscriptPath, parseLines, readTranscript } from "../src/audit/transcript.ts";
import { ActionLog, type ActionRecord } from "../src/log/actions.ts";
import { r10NoJudgment } from "../src/report/metrics.ts";
import { tempDir } from "./scratch_db.ts";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();

// ---- transcript line builders ------------------------------------------------

const bash = (s: number, command: string) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at(s),
    isSidechain: false,
    message: {
      role: "assistant",
      content: [{ type: "tool_use", name: "Bash", input: { command } }],
    },
  });
const otherTool = (s: number) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at(s),
    message: {
      role: "assistant",
      content: [{ type: "tool_use", name: "Read", input: { file_path: "x" } }],
    },
  });
const user = (s: number, content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "user",
    timestamp: at(s),
    isSidechain: false,
    message: { role: "user", content },
    ...extra,
  });

// ---- classifier --------------------------------------------------------------

Deno.test("classifier table: state-changing versus read-only versus unclassified", () => {
  const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);
  const table: [string, string[]][] = [
    ["bd update t-1 --status in_progress", ["state_changing"]],
    ["bd close t-1", ["state_changing"]],
    ["bd create 'a title' -p 2", ["state_changing"]],
    ["bd dep add t-1 t-2", ["state_changing"]],
    ["bd dep list t-1", ["read_only"]],
    ["bd show t-1 --json", ["read_only"]],
    ["bd list --json", ["read_only"]],
    ["bd ready", ["read_only"]],
    ["git push origin claude/x", ["state_changing"]],
    ["git -C /some/dir push --force-with-lease", ["state_changing"]],
    ["git commit -m 'fix'", ["state_changing"]],
    ["git status --short", ["read_only"]],
    ["git log --oneline -5", ["read_only"]],
    ["git diff HEAD~1", ["read_only"]],
    ["git branch", ["read_only"]],
    ["git branch -D old", ["state_changing"]],
    ["git add -A", ["state_changing"]],
    ["gh pr merge 3 --squash", ["state_changing"]],
    ["gh pr create --title t --body b", ["state_changing"]],
    ["gh pr view 3 --json state", ["read_only"]],
    ["gh pr list", ["read_only"]],
    ["gh issue comment 4 --body hi", ["state_changing"]],
    ["gh api repos/o/r/pulls/3", ["read_only"]],
    ["gh api -X POST repos/o/r/issues -f title=x", ["state_changing"]],
    ["herdr pane send w1 hello", ["state_changing"]],
    ["herdr tab create --label x", ["state_changing"]],
    ["herdr pane read w1", ["read_only"]],
    ["herdr tab list", ["read_only"]],
    ["ls -la", ["read_only"]],
    ["cat README.md", ["read_only"]],
  ];
  for (const [cmd, want] of table) assertEquals(kinds(cmd), want, cmd);
});

Deno.test("classifier: compound commands, env prefixes, quotes and heredocs", () => {
  const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);
  assertEquals(kinds("cd sub && git push origin x"), ["read_only", "state_changing"]);
  assertEquals(kinds("GIT_TERMINAL_PROMPT=0 git push"), ["state_changing"]);
  assertEquals(kinds("git log --oneline | head -3"), ["read_only", "read_only"]);
  // a quoted `;` and a quoted word that looks like a command do not split or classify
  assertEquals(kinds(`echo "bd update x; git push"`), ["read_only"]);
  // a heredoc body is text, not commands
  const heredoc = "git commit -m \"$(cat <<'EOF'\nfix thing\nbd update t-1\ngit push\nEOF\n)\"";
  // the `$(cat <<EOF ...)` body is followed too: `cat` only, never the heredoc text
  assertEquals(kinds(heredoc), ["state_changing", "read_only"]);
  assertEquals(analyzeCommand(heredoc)[0].cls.sub, "commit");
  assertEquals(kinds("bd list --json 2>&1"), ["read_only"]);
});

Deno.test("classifier: an unquoted heredoc body is expanded (inspected), a quoted one is inert", () => {
  const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);
  // quoted delimiters: body is text, however it looks
  for (const d of ["'EOF'", '"EOF"', "\\EOF"]) {
    assertEquals(kinds(`cat <<${d}\n$(git push)\n\`bd close t-1\`\nEOF`), ["read_only"], d);
  }
  // unquoted (and `<<-`): the substitutions run, so they are classified like any command text
  assertEquals(kinds("cat <<EOF\nnote $(git push origin x)\nEOF"), ["read_only", "state_changing"]);
  assertEquals(kinds("cat <<EOF\nnote `bd close t-1`\nEOF"), ["read_only", "state_changing"]);
  assertEquals(kinds("cat <<-EOF\n\t$(git push)\n\tEOF"), ["read_only", "state_changing"]);
  // an escaped substitution is literal text
  assertEquals(kinds("cat <<EOF\n\\$(git push)\nEOF"), ["read_only"]);
  // plain text in an unquoted body stays read-only
  assertEquals(kinds("cat <<EOF\nhello bd update\nEOF"), ["read_only"]);
  // what cannot be read is unclassified, never read_only
  assertEquals(kinds("cat <<EOF\n$(git push\nEOF").includes("unclassified"), true);
  // the rest of the operator's line is still a command
  assertEquals(kinds("cat <<'EOF' | git push\nbody\nEOF"), ["read_only", "state_changing"]);
});

// ---- command matching (R10a) -------------------------------------------------

function act(id: string, issued: number, commands: string[], extra: Partial<ActionRecord> = {}) {
  return {
    id,
    role: "worker",
    session: "w1",
    kind: "RUN",
    commands,
    accepts: ["ok"],
    input: {},
    issued_at: at(issued),
    ...extra,
  } as ActionRecord;
}
const tu = (s: number, command: string) => ({ at: at(s), tool: "Bash", command });

Deno.test("audit: a printed command matches once the baton flags are dropped", () => {
  const actions = [act("a-1", 10, ["baton task start t-1 --session w1"])];
  const ran = "baton task start t-1 --session w1 --state-dir '/s dir/x' --beads-dir /b";
  const r = auditCommand(tu(20, ran), actions);
  assertEquals([r.offTable.length, r.matched], [0, 1]);
});

Deno.test("audit: baton next|done|task|tick|audit calls always match", () => {
  for (
    const c of [
      "baton next --as worker --session w1",
      "baton done a-1 --result ok",
      "baton tick",
      "baton audit",
    ]
  ) {
    const r = auditCommand(tu(5, c), []);
    assertEquals([c, r.offTable.length, r.matched], [c, 0, 1]);
  }
});

Deno.test("audit: the printed baton dispatch line is not off-table; a redirect on it is", () => {
  const line = "baton dispatch t-1 --to w-1 --create --model m --cwd /w --state-dir /s";
  assertEquals(auditCommand(tu(5, line), []).offTable.length, 0);
  assertEquals(auditCommand(tu(5, `${line} > f`), []).offTable.length, 1);
});

Deno.test("audit: the printed baton day line is not off-table; a redirect on it is", () => {
  const line = "baton day e2 --record r-1 --state-dir /s --beads-dir /b";
  const ok = auditCommand(tu(5, line), []);
  assertEquals([ok.offTable.length, ok.matched], [0, 1]);
  assertEquals(auditCommand(tu(5, "baton day status --state-dir /s"), []).offTable.length, 0);
  assertEquals(auditCommand(tu(5, `${line} > f`), []).offTable.length, 1);
});

Deno.test("audit: the day start, return and rollover lines (child 7 PR B) are not off-table", () => {
  for (
    const l of [
      "baton day s1 --record r-1 --state-dir /s --beads-dir /b",
      "baton day s6 --record r-1 --worker w1 --state-dir /s --beads-dir /b",
      "baton day s8 --record r-1 --item open_ask:a-1 --state-dir /s --beads-dir /b",
      "baton day s8 --record r-1 --item idx-3 --state-dir /s",
      "baton day rollover --record r-1 --state-dir /s --beads-dir /b",
    ]
  ) {
    const ok = auditCommand(tu(5, l), []);
    assertEquals([ok.offTable.length, ok.matched], [0, 1], l);
    assertEquals(auditCommand(tu(5, `${l} > f`), []).offTable.length, 1, l);
  }
});

Deno.test("audit: the printed baton epic close line (child 8 PR B) is not off-table; a redirect is", () => {
  const line = "baton epic close bt-1 --session w-1 --state-dir /s --beads-dir /b";
  const ok = auditCommand(tu(5, line), []);
  assertEquals([ok.offTable.length, ok.matched], [0, 1]);
  assertEquals(auditCommand(tu(5, `${line} > f`), []).offTable.length, 1);
});

Deno.test("audit: baton other-handled and report are not off-table; redirects and unknowns are", () => {
  const ok = auditCommand(tu(5, "baton other-handled t1 --session o1"), []);
  assertEquals([ok.offTable.length, ok.matched], [0, 1]);
  assertEquals(auditCommand(tu(5, "baton report --telemetry t.jsonl"), []).offTable.length, 0);
  assertEquals(auditCommand(tu(5, "baton other-handled t1 > f"), []).offTable.length, 1);
  assertEquals(auditCommand(tu(5, "baton frobnicate"), []).offTable.length, 1);
});

Deno.test("audit: the gate flow adds no baton subcommand; its `baton done` lines are self-matched", () => {
  // ASK, RULE_REVIEW and the user's answer all go through `done` (already in BATON_SELF)
  for (
    const line of [
      "baton done a-1 --result filled --file /tmp/ask.json --state-dir /s --beads-dir /b",
      "baton done a-2 --result rule --file /tmp/review.json",
      "baton done a-3 --result no_rule",
      "baton done a-4 --result answer:g-1 --answer A",
    ]
  ) {
    const r = auditCommand(tu(5, line), []);
    assertEquals([r.offTable.length, r.matched], [0, 1], line);
  }
  // a redirect is still off-table
  assertEquals(
    auditCommand(tu(5, "baton done a-4 --result answer:g-1 --answer A > f"), []).offTable.length,
    1,
  );
});

Deno.test("audit: an off-table bd update or git push is flagged", () => {
  const actions = [act("a-1", 10, ["baton task start t-1 --session w1"])];
  const r = auditCommand(tu(20, "bd update t-1 --status closed && git push origin x"), actions);
  assertEquals(r.offTable.map((o) => `${o.program} ${o.sub}`), ["bd update", "git push"]);
  assertEquals(r.offTable[0].category, "task_store");
});

Deno.test("audit: read-only commands are never flagged (false positives)", () => {
  const r = auditCommand(
    tu(
      20,
      "bd show t-1 && git status && git log --oneline && gh pr view 3 && ls && herdr pane read w1",
    ),
    [],
  );
  assertEquals([r.offTable.length, r.matched, r.unclassified], [0, 0, 0]);
});

Deno.test("audit: a command is not matched to an action issued after it", () => {
  const actions = [act("a-1", 100, ["bd close t-1"])];
  assertEquals(auditCommand(tu(20, "bd close t-1"), actions).offTable.length, 1);
  assertEquals(auditCommand(tu(100, "bd close t-1"), actions).offTable.length, 0);
});

Deno.test("audit: an open orchestrator `WORK judge` is not task work: git add/commit stay off-table", () => {
  const judge = [
    act("a-1", 10, [], { kind: "WORK", task: "s1", detail: "judge", role: "orchestrator" }),
  ];
  for (const c of ["git add -A", "git commit -m x"]) {
    assertEquals(auditCommand(tu(20, c), judge).offTable.length, 1, c);
  }
  // a task WORK open next to the judge still authorizes them
  const both = [...judge, act("a-2", 11, [], { kind: "WORK", task: "t-1" })];
  assertEquals(auditCommand(tu(20, "git commit -m x"), both).offTable.length, 0);
});

Deno.test("audit: git add and git commit (not push) inside an open WORK are allowed by default", () => {
  const work = [act("a-1", 10, [], { kind: "WORK", task: "t-1" })];
  for (const c of ["git add -A", "git commit -m x", "git add . && git commit -m x"]) {
    assertEquals(auditCommand(tu(20, c), work).offTable.length, 0, c);
  }
  // push and other writes are still flagged inside a WORK
  assertEquals(auditCommand(tu(20, "git push origin x"), work).offTable.length, 1);
  assertEquals(auditCommand(tu(20, "bd close t-1"), work).offTable.length, 1);
  // outside a WORK, or after it is done, the same commits are flagged
  const run = [act("a-1", 10, ["baton task start t-1 --session w1"])];
  assertEquals(auditCommand(tu(20, "git commit -m x"), run).offTable.length, 1);
  const done = [act("a-1", 10, [], { kind: "WORK", done_at: at(15) })];
  assertEquals(auditCommand(tu(60, "git commit -m x"), done).offTable.length, 1);
  // configurable: an empty list allows nothing, a category allows all of it
  assertEquals(
    auditCommand(tu(20, "git commit -m x"), work, { allowInWork: [] }).offTable.length,
    1,
  );
  assertEquals(
    auditCommand(tu(20, "git push x"), work, { allowInWork: ["git"] }).offTable.length,
    0,
  );
});

// ---- classifier: writes behind control structures, wrappers and substitutions ------------

const writes = (cmd: string) =>
  analyzeCommand(cmd).filter((s) => s.cls.kind === "state_changing").map((s) =>
    `${s.cls.program} ${s.cls.sub}`
  );

Deno.test("classifier: a write inside a control structure is classified like the plain command", () => {
  const cases: [string, string[]][] = [
    // a loop body may run many times: unclassified, not a single state-changing execution (fix16)
    ["for x in a b; do bd close $x; done", []],
    ["while true; do git push origin x; done", []],
    ["until false; do gh pr merge 3; done", []],
    ["if true; then bd close t-1; else git push; fi", ["bd close", "git push"]],
    ["if bd show t-1; then bd update t-1 --status x; fi", ["bd update"]],
    ["{ bd close t-1; }", ["bd close"]],
    ["( cd x && git push origin y )", ["git push"]],
    ["! git push origin x", ["git push"]],
    ["for i in 1 2\ndo\n  bd close t-$i\ndone", []],
    ["true && { git commit -m x; git push; }", ["git commit", "git push"]],
  ];
  for (const [cmd, want] of cases) assertEquals(writes(cmd), want, cmd);
});

Deno.test("classifier: a write behind a wrapper or an interpreter is classified like the plain command", () => {
  const cases: [string, string[]][] = [
    [`bash -c "git push origin x"`, ["git push"]],
    [`sh -c 'bd close t-1 && git push'`, ["bd close", "git push"]],
    [`/bin/zsh -c "gh pr merge 1"`, ["gh pr merge"]],
    [`bash -c "bash -c 'git push'"`, ["git push"]],
    [`eval "bd close t-1"`, ["bd close"]],
    ["timeout 60 gh pr merge 3", ["gh pr merge"]],
    ["timeout -s KILL 5 git push", ["git push"]],
    ["env -u FOO git push", ["git push"]],
    ["env FOO=1 BAR=2 bd close t-1", ["bd close"]],
    ["nohup git push &", ["git push"]],
    ["command git push", ["git push"]],
    ["time bd close t-1", ["bd close"]],
    ["nice -n 5 bd close t-1", ["bd close"]],
    // find -exec runs its payload once per matched file: unclassified, not a write (fix17)
    ["find . -name x -exec bd close {} \\;", []],
    ["exec git push", ["git push"]],
  ];
  for (const [cmd, want] of cases) assertEquals(writes(cmd), want, cmd);
});

Deno.test("classifier: a write inside $(...) or backticks is classified, quoted or not", () => {
  const cases: [string, string[]][] = [
    ["ID=$(bd create 'a title' -p 2)", ["bd create"]],
    ["export ID=$(bd create x)", ["bd create"]],
    [`echo "$(git push)"`, ["git push"]],
    ["bd close $(bd list --ids)", ["bd close"]],
    ["x=`gh pr merge 1`", ["gh pr merge"]],
    [`echo "id: \`bd create x\`"`, ["bd create"]],
    ["echo $(echo $(git push))", ["git push"]],
    ["cat <(bd close t-1)", ["bd close"]],
  ];
  for (const [cmd, want] of cases) assertEquals(writes(cmd), want, cmd);
  // a single-quoted substitution is text, not a command
  assertEquals(writes(`echo '$(git push)'`), []);
});

Deno.test("classifier: what it cannot read is unclassified, never read_only", () => {
  const unclassified = (cmd: string) =>
    analyzeCommand(cmd).filter((s) => s.cls.kind === "unclassified").length;
  for (
    const c of [
      "bash script.sh",
      "curl x | bash",
      "bash <<EOF\nbd close t-1\nEOF",
      "ssh host 'git push'",
      "$CMD close t-1",
      "$(which bd) close t-1",
      "source ./x.sh",
      "case $x in a) git push;; esac",
      "f() { git push; }",
      `echo "unterminated`,
      "echo $(git push",
      "env -S 'git push'",
      "bd list | xargs -n1 bd close",
      "echo t-1 | xargs -I{} bd close {}",
      "xargs rm",
      "xargs bash -c 'x'",
    ]
  ) {
    assert(unclassified(c) > 0, c);
  }
  // readable commands are not unclassified
  assertEquals(unclassified("for x in a; do echo $x; done"), 0);
  assertEquals(unclassified("bash -c 'ls'"), 0);
  assertEquals(unclassified("command -v bd"), 0);
});

Deno.test("audit: a write behind a structure, wrapper or substitution is flagged off-table", () => {
  const actions = [act("a-1", 10, ["baton task start t-1 --session w1"])];
  for (
    const c of [
      "bash -c 'git push origin x'",
      "ID=$(bd create 'x')",
    ]
  ) {
    assertEquals(auditCommand(tu(20, c), actions).offTable.length, 1, c);
  }
  // xargs is not a transparent wrapper (fix15): the payload gets extra arguments and may run
  // many times, so even a printed line is never consumed through it; it is unclassified.
  const viaXargs = auditCommand(
    tu(20, "echo t-1 | xargs bd close"),
    [act("a-2", 10, ["bd close t-1"])],
  );
  assertEquals(
    [viaXargs.consumed.length, viaXargs.matched, viaXargs.offTable.length, viaXargs.unclassified],
    [0, 0, 0, 1],
  );
  // a read-only payload stays read-only
  const xr = analyzeCommand("find . -name x | xargs -0 -n1 echo");
  assert(xr.every((s) => s.cls.kind !== "state_changing" && s.cls.kind !== "unclassified"));
  assertEquals(
    analyzeCommand("ls | xargs wc -l").map((s) => s.cls.kind).includes("unclassified"),
    false,
  );
  // a loop body may run many times: even a printed line is not matched, the command is unknown (fix16)
  const ran = "for i in 1; do baton task start t-1 --session w1 --state-dir /s; done";
  const looped = auditCommand(tu(20, ran), actions);
  assertEquals([looped.offTable.length, looped.matched, looped.unclassified], [0, 0, 1]);
  const loopWrite = auditCommand(tu(20, "for x in a; do bd close $x; done"), actions);
  assertEquals([loopWrite.offTable.length, loopWrite.unclassified], [0, 1]);
  assertEquals(
    auditCommand(tu(20, "timeout 9 baton task start t-1 --session w1"), actions).matched,
    1,
  );
  // an unreadable command is counted unclassified
  assertEquals(auditCommand(tu(20, "bash run.sh"), actions).unclassified, 1);
});

Deno.test("audit: a redirection a command adds is not covered by its authorization (fix14)", () => {
  const actions = [act("a-1", 10, ["bd close t-1", "git commit -m x"])];
  // the base command still matches; the redirection is an off-table segment of its own
  const r = auditCommand(tu(20, "bd close t-1 > out.txt"), actions);
  assertEquals([r.matched, r.offTable.length], [1, 1]);
  assertEquals([r.offTable[0].program, r.offTable[0].category], ["<redirect>", "other"]);
  assertEquals(r.offTable[0].normalized, "<redirect>");
  const a = auditCommand(tu(20, "bd close t-1 >> log.txt 2>&1"), actions);
  assertEquals([a.matched, a.offTable.length], [1, 1]);
  // harmless redirections add nothing
  const ok = auditCommand(tu(20, "bd close t-1 > /dev/null 2>&1"), actions);
  assertEquals([ok.matched, ok.offTable.length], [1, 0]);
  // a computed redirect target is unclassified, not off-table
  const u = auditCommand(tu(20, "bd close t-1 > $OUT"), actions);
  assertEquals([u.matched, u.offTable.length, u.unclassified], [1, 0, 1]);
  // an unprinted command with a redirection: the command and the redirection are both flagged
  const x = auditCommand(tu(20, "bd update t-1 > out.txt"), actions);
  assertEquals(x.offTable.map((o) => o.program), ["bd", "<redirect>"]);
  // in-work git commit stays allowed, its redirection does not
  const work = [act("w-1", 10, [], { kind: "WORK", task: "t-1" })];
  const w = auditCommand(tu(20, "git commit -m x > c.log"), work);
  assertEquals([w.matched, w.offTable.map((o) => o.program)], [1, ["<redirect>"]]);
  // self-matched baton calls, redirected or repeated with a redirect
  for (
    const c of ["baton next --as worker > out.txt", "baton tick &> t.log", "baton audit >> a.log"]
  ) {
    const s = auditCommand(tu(5, c), []);
    assertEquals([c, s.matched, s.offTable.map((o) => o.program)], [c, 1, ["<redirect>"]]);
  }
  const two = auditCommand(tu(5, "baton done a-1 --result ok; baton done a-2 --result ok > f"), []);
  assertEquals([two.matched, two.offTable.length], [2, 1]);
  // a wrapper or -c payload with a redirect: flagged once
  const w2 = auditCommand(tu(20, "timeout 9 bd close t-1 > out.txt"), actions);
  assertEquals([w2.matched, w2.offTable.length], [1, 1]);
  // the printed line itself does not need to carry the redirection
  assertEquals(auditCommand(tu(20, "bd close t-1"), actions).offTable.length, 0);
});

Deno.test("audit: a printed line is consumed once per action unless the action prints it again", () => {
  const once = [act("a-1", 10, ["bd close t-1"])];
  const used = new Map<string, number>();
  assertEquals(auditCommand(tu(20, "bd close t-1"), once, { used }).offTable.length, 0);
  assertEquals(auditCommand(tu(21, "bd close t-1"), once, { used }).offTable.length, 1);
  // within one tool use too
  assertEquals(auditCommand(tu(22, "bd close t-1; bd close t-1"), once).offTable.length, 1);
  // printed twice: allowed twice
  const twice = [act("a-1", 10, ["bd close t-1", "bd close t-1"])];
  assertEquals(auditCommand(tu(22, "bd close t-1; bd close t-1"), twice).offTable.length, 0);
  assertEquals(
    auditCommand(tu(22, "bd close t-1; bd close t-1; bd close t-1"), twice).offTable.length,
    1,
  );
  // another action that printed it again gives it a fresh use
  const two = [act("a-1", 10, ["bd close t-1"]), act("a-2", 30, ["bd close t-1"])];
  const u2 = new Map<string, number>();
  assertEquals(auditCommand(tu(20, "bd close t-1"), two, { used: u2 }).offTable.length, 0);
  assertEquals(auditCommand(tu(40, "bd close t-1"), two, { used: u2 }).offTable.length, 0);
  assertEquals(auditCommand(tu(41, "bd close t-1"), two, { used: u2 }).offTable.length, 1);
});

Deno.test("audit: a command is not matched to an action issued even one second after it", () => {
  const actions = [act("a-1", 21, ["bd close t-1"])];
  assertEquals(auditCommand(tu(20, "bd close t-1"), actions).offTable.length, 1);
  assertEquals(auditCommand(tu(21, "bd close t-1"), actions).offTable.length, 0);
  // the skew exists only as an explicit option for rounded timestamps
  const sec = [act("a-1", 20, ["bd close t-1"], { issued_at: "2026-01-01T00:00:20.700Z" })];
  const early = { at: "2026-01-01T00:00:20.000Z", tool: "Bash", command: "bd close t-1" };
  assertEquals(auditCommand(early, sec).offTable.length, 1);
  assertEquals(auditCommand(early, sec, { skewMs: 999 }).offTable.length, 0);
});

// ---- transcript shape: human versus harness turns ----------------------------

Deno.test("transcript: harness insertions are not human turns", () => {
  const p = parseLines([
    user(1, [{ type: "tool_result", tool_use_id: "x", content: "out" }]),
    user(2, "<system-reminder>context</system-reminder>", { isMeta: true }),
    user(3, "a task finished", { origin: { kind: "task-notification" } }),
    user(4, "message from another session", { origin: { kind: "peer" }, isMeta: true }),
    user(5, "<task-notification>done</task-notification>"),
    user(6, "sub-agent line", { isSidechain: true }),
    user(7, "<command-name>/clear</command-name>"),
    user(8, "[Request interrupted by user]"),
    user(9, "please do the thing", { origin: { kind: "human" } }),
    user(10, "and another one"),
    user(11, [{ type: "text", text: "typed with an attachment" }, { type: "image", source: {} }]),
    user(12, "the summary of a compaction", { isCompactSummary: true }),
  ]);
  assertEquals(
    p.turns.map((t) => t.harness),
    [
      "tool_result",
      "meta",
      "origin:task-notification",
      "meta",
      "tag:task-notification",
      "sidechain",
      "tag:command-name",
      "interrupt",
      null,
      null,
      null,
      "compact_summary",
    ],
  );
  assertEquals(p.turns[10].text, "typed with an attachment");
});

Deno.test("transcript: tool_use extraction (Bash command text, other tools by name)", () => {
  const p = parseLines([bash(1, "bd show t-1"), otherTool(2), "not json", "[1,2]"]);
  assertEquals(p.toolUses.map((t) => [t.tool, t.command]), [["Bash", "bd show t-1"], [
    "Read",
    undefined,
  ]]);
  assertEquals(p.malformed, 2);
});

Deno.test("transcript path: every non-alphanumeric character of the cwd becomes a dash", () => {
  assertEquals(claudeTranscriptPath("/c", "/a/b.c/d", "s1"), "/c/projects/-a-b-c-d/s1.jsonl");
});

// ---- provenance --------------------------------------------------------------

const turn = async (s: number, text: string, source: "user" | "queued_command" = "user") =>
  ({ at: at(s), text, source, harness: null, hash: await textHash(text) }) as HashedTurn;
const delivery = async (id: string, s: number, text: string) => ({
  id,
  text_hash: await textHash(text),
  delivered_at: at(s),
});

Deno.test("provenance: a turn with the delivered text and a delivery record is not human", async () => {
  const p = matchProvenance([await turn(11, "run baton next")], [
    await delivery("d1", 10, "run baton next"),
  ]);
  assertEquals([p.human.length, p.matched.map((m) => m.delivery)], [0, ["d1"]]);
});

Deno.test("provenance: the same text typed with no delivery record is a human turn", async () => {
  const p = matchProvenance([await turn(11, "run baton next")], []);
  assertEquals(p.human.length, 1);
});

Deno.test("provenance: each delivery matches at most one turn", async () => {
  const p = matchProvenance(
    [await turn(11, "run baton next"), await turn(12, "run baton next")],
    [await delivery("d1", 10, "run baton next")],
  );
  assertEquals([p.matched.length, p.human.length], [1, 1]);
  assertEquals(p.human[0].at, at(12), "the first turn after the delivery is the matched one");
});

Deno.test("provenance: a turn before delivered_at is not matched; a taken delivery is not reused", async () => {
  const early = matchProvenance([await turn(5, "run baton next")], [
    await delivery("d1", 10, "run baton next"),
  ]);
  assertEquals([early.matched.length, early.human.length], [0, 1]);
  const reused = matchProvenance(
    [await turn(11, "run baton next")],
    [await delivery("d1", 10, "run baton next")],
    new Set(["d1"]),
  );
  assertEquals(reused.human.length, 1);
});

Deno.test("provenance: other text is human; harness turns never are; a queued copy counts once", async () => {
  const harness = { ...(await turn(1, "x")), harness: "meta" };
  const p = matchProvenance(
    [
      harness,
      await turn(20, "do something else"),
      await turn(21, "do something else", "queued_command"),
    ],
    [await delivery("d1", 10, "run baton next")],
  );
  assertEquals(p.human.length, 1);
});

// ---- runAudit: cursor, torn lines, no double counting ------------------------

async function auditRig() {
  const dir = await tempDir();
  const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(Date.UTC(2026, 0, 1, 0, 0, 0)));
  const transcript = `${dir}/w1.jsonl`;
  const store = new AuditStore(dir);
  const deps = () => ({
    clock: () => new Date(Date.UTC(2026, 0, 1, 1, 0, 0)),
    store,
    sessions: [{ id: "w1", transcript }],
    events: () => log.events(),
    actions: () => log.actions(),
  });
  return { dir, log, transcript, store, deps, clean: () => Deno.remove(dir, { recursive: true }) };
}

Deno.test("runAudit: counts human turns and off-table commands once across runs; resumes from the cursor", async () => {
  const r = await auditRig();
  try {
    await r.log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      kind: "RUN",
      commands: ["baton task start t-1 --session w1"],
      accepts: ["ok"],
      input: {},
    });
    await Deno.writeTextFile(
      r.transcript,
      [
        bash(5, "baton task start t-1 --session w1 --state-dir /s"),
        bash(6, "bd update t-1 --status closed"),
        bash(7, "bd show t-1"),
        user(8, "please stop doing that"),
        user(9, [{ type: "tool_result", content: "x" }]),
      ].join("\n") + "\n",
    );
    const a = await runAudit(r.deps());
    assertEquals([a.newOffTable, a.matchedCommands, a.newHumanTurns], [1, 1, 1]);

    // nothing new: nothing counted again
    const b = await runAudit(r.deps());
    assertEquals([b.newOffTable, b.matchedCommands, b.newHumanTurns], [0, 0, 0]);

    // a torn last line is left for later, then counted once when completed
    const more = bash(30, "git push origin x");
    await Deno.writeTextFile(
      r.transcript,
      user(20, "another human turn") + "\n" + more.slice(0, 40),
      {
        append: true,
      },
    );
    const c = await runAudit(r.deps());
    assertEquals([c.newHumanTurns, c.newOffTable], [1, 0]);
    await Deno.writeTextFile(r.transcript, more.slice(40) + "\n", { append: true });
    const d = await runAudit(r.deps());
    assertEquals([d.newHumanTurns, d.newOffTable], [0, 1]);

    const recs = await r.store.records();
    assertEquals(recs.filter((x) => x.type === "human_turn").length, 2);
    assertEquals(recs.filter((x) => x.type === "offtable").length, 2);
    const human = recs.find((x) => x.type === "human_turn");
    assert(human?.type === "human_turn" && human.request === null);
    assert(!JSON.stringify(recs).includes("please stop"), "no message text is stored");
  } finally {
    await r.clean();
  }
});

Deno.test("handledCommandOf: only `<allowlisted command> <plain word>` is kept (bt-rcq.53)", () => {
  const allow = ["/herdr-tab-orchestration"];
  assertEquals(handledCommandOf("/herdr-tab-orchestration 中断", allow), {
    command: "/herdr-tab-orchestration",
    arg: "中断",
  });
  assertEquals(handledCommandOf("  /herdr-tab-orchestration 再開\n", allow)?.arg, "再開");
  // not on the allowlist, or no allowlist at all
  assertEquals(handledCommandOf("/other 中断", allow), undefined);
  assertEquals(handledCommandOf("/herdr-tab-orchestration 中断", []), undefined);
  assertEquals(handledCommandOf("/herdr-tab-orchestration 中断", undefined), undefined);
  // a remark that merely starts with the command, an argument with punctuation or a second word
  assertEquals(
    handledCommandOf(
      "/herdr-tab-orchestration の中断はやはり受け入れできない、不具合がある",
      allow,
    ),
    undefined,
  );
  assertEquals(handledCommandOf("/herdr-tab-orchestration 中断 しない", allow), undefined);
  assertEquals(handledCommandOf("/herdr-tab-orchestration key=abc.def", allow), undefined);
  assertEquals(handledCommandOf("/herdr-tab-orchestration", allow), undefined);
  assertEquals(handledCommandOf("please /herdr-tab-orchestration 中断", allow), undefined);
});

Deno.test("runAudit: an allowlisted slash-command turn is recorded with its command and argument; others are not", async () => {
  const r = await auditRig();
  try {
    const slash = (s: number, name: string, args: string) =>
      user(
        s,
        `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n` +
          `<command-args>${args}</command-args>`,
      );
    await Deno.writeTextFile(
      r.transcript,
      [
        slash(5, "herdr-tab-orchestration", "中断"),
        slash(6, "herdr-tab-orchestration", "の中断は受け入れできない、不具合がある"),
        slash(7, "other-skill", "中断"),
        user(8, "plain text"),
      ].join("\n") + "\n",
    );
    await runAudit({ ...r.deps(), handledCommands: ["/herdr-tab-orchestration"] });
    const human = (await r.store.records()).filter((x) => x.type === "human_turn");
    assertEquals(human.length, 4);
    const withCommand = human.filter((h) => h.type === "human_turn" && h.command !== undefined);
    assertEquals(withCommand.length, 1);
    assert(withCommand[0].type === "human_turn");
    assertEquals([withCommand[0].command, withCommand[0].arg], [
      "/herdr-tab-orchestration",
      "中断",
    ]);
    // the text itself is still never stored
    const raw = await Deno.readTextFile(r.store.logPath);
    assertEquals(raw.includes("不具合"), false);
    assertEquals(raw.includes("plain text"), false);
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: stores hashes only (no command arguments, no transcript path)", async () => {
  const r = await auditRig();
  try {
    await Deno.writeTextFile(
      r.transcript,
      [
        bash(5, "bd comments add t-1 --body 'synthetic-secret-value-123'"),
        bash(6, "herdr pane send w-private-handle 'private text'"),
        bash(7, "ID=$(bd create 'confidential synthetic title')"),
      ].join("\n") + "\n",
    );
    const a = await runAudit(r.deps());
    assertEquals(a.newOffTable, 3);
    const raw = await Deno.readTextFile(r.store.logPath);
    for (const s of ["synthetic-secret", "private", "confidential", "w-private", r.transcript]) {
      assert(!raw.includes(s), `audit.jsonl must not contain ${s}`);
    }
    assert(!(await Deno.readTextFile(r.store.cursorPath)).includes(r.transcript));
    const recs = await r.store.records();
    const off = recs.filter((x) => x.type === "offtable");
    for (const o of off) {
      assert(o.type === "offtable" && /^[0-9a-f]{64}$/.test(o.command), "command is a sha256");
    }
    assertEquals(
      off.map((o) => o.type === "offtable" ? `${o.program} ${o.sub}` : ""),
      ["bd comments add", "herdr pane send", "bd create"],
    );
    const run = recs.find((x) => x.type === "audit_run");
    assert(run?.type === "audit_run");
    assertEquals(run.sessions.length, 1);
    assert(/^[0-9a-f]{64}$/.test(run.sessions[0].path_hash));
    assertEquals(run.sessions[0].path_hash, await textHash(r.transcript));
    assert(!("path" in run.sessions[0]));
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: a printed line is consumed once across runs", async () => {
  const r = await auditRig();
  try {
    await r.log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      kind: "RUN",
      commands: ["bd close t-1"],
      accepts: ["ok"],
      input: {},
    });
    await Deno.writeTextFile(r.transcript, bash(5, "bd close t-1") + "\n");
    const a = await runAudit(r.deps());
    assertEquals([a.newOffTable, a.matchedCommands], [0, 1]);
    // a later run (cursor moved) runs the same line again: the one use is spent
    await Deno.writeTextFile(r.transcript, bash(900, "bd close t-1") + "\n", { append: true });
    const b = await runAudit(r.deps());
    assertEquals([b.newOffTable, b.matchedCommands], [1, 0]);
    const cm = (await r.store.records()).filter((x) => x.type === "command_match");
    assertEquals(cm.length, 1);
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: a delivery record matches its turn; the same text without one is human", async () => {
  const r = await auditRig();
  try {
    await r.log.delivery({
      id: "d-1",
      session: "w1",
      channel: "notify",
      text_hash: await textHash("run baton next"),
      delivered_at: at(10),
    });
    await Deno.writeTextFile(
      r.transcript,
      [user(11, "run baton next"), user(50, "run baton next")].join("\n") + "\n",
    );
    const a = await runAudit(r.deps());
    assertEquals([a.deliveriesMatched, a.newHumanTurns], [1, 1]);
    const human = (await r.store.records()).filter((x) => x.type === "human_turn");
    assertEquals(human.map((h) => h.at), [at(50)]);
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: a missing transcript is reported, a shrunken one is read again", async () => {
  const r = await auditRig();
  try {
    const none = await runAudit(r.deps());
    assertEquals(none.missing, ["w1"]);
    await Deno.writeTextFile(r.transcript, user(1, "one") + "\n" + user(2, "two") + "\n");
    await runAudit(r.deps());
    await Deno.writeTextFile(r.transcript, user(3, "three") + "\n"); // rewritten, shorter
    assertEquals((await readTranscript(r.transcript, 10_000))?.restarted, true);
    const a = await runAudit(r.deps());
    assertEquals(a.newHumanTurns, 1, "the cursor is past the end of the shorter file: read again");
  } finally {
    await r.clean();
  }
});

// ---- replay safety and queued provenance across cursor boundaries ------------------

const bashId = (id: string, s: number, command: string) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at(s),
    isSidechain: false,
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
    },
  });
const queued = (s: number, prompt: string) =>
  JSON.stringify({
    type: "attachment",
    timestamp: at(s),
    attachment: { type: "queued_command", prompt, commandMode: "prompt" },
  });

Deno.test("runAudit: a replayed transcript (cursor lost after the records were appended) flags nothing new", async () => {
  const r = await auditRig();
  try {
    await r.log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      kind: "RUN",
      commands: ["bd close t-1"],
      accepts: ["ok"],
      input: {},
    });
    await Deno.writeTextFile(
      r.transcript,
      [bashId("tu-1", 5, "bd close t-1"), bashId("tu-2", 6, "git push origin x")].join("\n") + "\n",
    );
    const a = await runAudit(r.deps());
    assertEquals([a.newOffTable, a.matchedCommands], [1, 1]);
    // crash between the append and the cursor save: the cursor is gone, the file is read again
    await Deno.remove(r.store.cursorPath);
    const b = await runAudit(r.deps());
    assertEquals([b.newOffTable, b.matchedCommands], [0, 0], "no allowance consumed twice");
    const recs = await r.store.records();
    assertEquals(recs.filter((x) => x.type === "offtable").length, 1);
    assertEquals(recs.filter((x) => x.type === "command_match").length, 1);
    const raw = await Deno.readTextFile(r.store.logPath);
    assert(!raw.includes("tu-1") && !raw.includes("tu-2"), "only the hash of the id is stored");
    assertEquals(recs.filter((x) => x.type === "tool_audited").length, 2);
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: a completion marker without its evidence does not hide the command on replay (fix15)", async () => {
  for (const mode of ["old-order", "evidence-lost"] as const) {
    const r = await auditRig();
    try {
      await Deno.writeTextFile(
        r.transcript,
        [bashId("tu-1", 5, "git push origin x")].join("\n") + "\n",
      );
      const a = await runAudit(r.deps());
      assertEquals(a.newOffTable, 1);
      const lines = (await Deno.readTextFile(r.store.logPath)).split("\n").filter((l) => l !== "");
      const recs = lines.map((l) => JSON.parse(l));
      const marker = recs.findIndex((x) => x.type === "tool_audited");
      const evidence = recs.findIndex((x) => x.type === "offtable");
      assert(evidence >= 0 && marker > evidence, "the marker is written after its evidence");
      // a torn append: the marker survived, the evidence did not
      const kept = lines.filter((_, i) => i !== evidence);
      if (mode === "old-order") {
        const m = JSON.parse(kept[marker - 1]);
        delete m.evidence; // an older marker carried no evidence list...
        m.key = m.key.replace(/^tu2:/, "tu:"); // ...and had this key
        kept[marker - 1] = JSON.stringify(m);
      }
      await Deno.writeTextFile(r.store.logPath, kept.join("\n") + "\n");
      await Deno.remove(r.store.cursorPath);
      const b = await runAudit(r.deps());
      assertEquals(b.newOffTable, 1, `${mode}: the unauthorized command is flagged again`);
      assertEquals((await r.store.records()).filter((x) => x.type === "offtable").length, 1);
      // once complete, the marker is trusted: a further replay flags nothing
      await Deno.remove(r.store.cursorPath);
      assertEquals((await runAudit(r.deps())).newOffTable, 0, mode);
    } finally {
      await r.clean();
    }
  }
});

Deno.test("runAudit: a queued prompt matched to a delivery, then its user line in a later run, is one delivered prompt", async () => {
  const r = await auditRig();
  try {
    await r.log.delivery({
      id: "d-1",
      session: "w1",
      channel: "notify",
      text_hash: await textHash("run baton next"),
      delivered_at: at(10),
    });
    await Deno.writeTextFile(r.transcript, queued(11, "run baton next") + "\n");
    const a = await runAudit(r.deps());
    assertEquals([a.deliveriesMatched, a.newHumanTurns], [1, 0]);
    await Deno.writeTextFile(r.transcript, user(12, "run baton next") + "\n", { append: true });
    const b = await runAudit(r.deps());
    assertEquals([b.deliveriesMatched, b.newHumanTurns], [0, 0], "the queued copy is not human");
    // a second user line with the same text is a new turn: the copy was consumed once
    await Deno.writeTextFile(r.transcript, user(13, "run baton next") + "\n", { append: true });
    const c = await runAudit(r.deps());
    assertEquals(c.newHumanTurns, 1);
    const raw = await Deno.readTextFile(r.store.logPath);
    assert(!raw.includes("run baton next"));
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: a human prompt queued, then its user line in a later run, counts once", async () => {
  const r = await auditRig();
  try {
    await Deno.writeTextFile(r.transcript, queued(20, "do something else") + "\n");
    assertEquals((await runAudit(r.deps())).newHumanTurns, 1);
    await Deno.writeTextFile(r.transcript, user(21, "do something else") + "\n", { append: true });
    assertEquals((await runAudit(r.deps())).newHumanTurns, 0);
    // replay of everything (cursor lost): nothing is counted again
    await Deno.remove(r.store.cursorPath);
    assertEquals((await runAudit(r.deps())).newHumanTurns, 0);
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: a queued_turn cut off from its human_turn does not drop the prompt on replay (fix27)", async () => {
  const r = await auditRig();
  try {
    await Deno.writeTextFile(r.transcript, queued(20, "do something else") + "\n");
    assertEquals((await runAudit(r.deps())).newHumanTurns, 1);
    const lines = (await Deno.readTextFile(r.store.logPath)).split("\n").filter((l) => l !== "");
    const types = lines.map((l) => JSON.parse(l).type as string);
    assert(
      types.indexOf("human_turn") >= 0 &&
        types.indexOf("human_turn") < types.indexOf("queued_turn"),
      "the human evidence is written before the queued_turn",
    );
    // the append was cut after the queued_turn: the human_turn is lost
    const kept = lines.filter((l) => JSON.parse(l).type !== "human_turn");
    await Deno.writeTextFile(r.store.logPath, kept.join("\n") + "\n");
    await Deno.remove(r.store.cursorPath);
    await Deno.writeTextFile(r.transcript, user(21, "do something else") + "\n", { append: true });
    const b = await runAudit(r.deps());
    assertEquals(b.newHumanTurns, 1, "the intervention is derived again, exactly once");
    const recs = await r.store.records();
    assertEquals(recs.filter((x) => x.type === "human_turn").length, 1);
    await Deno.remove(r.store.cursorPath);
    assertEquals((await runAudit(r.deps())).newHumanTurns, 0, "a further replay counts nothing");
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: an attachment and its user line in one batch, replayed before the cursor save (fix17)", async () => {
  const r = await auditRig();
  try {
    await r.log.delivery({
      id: "d-1",
      session: "w1",
      channel: "notify",
      text_hash: await textHash("run baton next"),
      delivered_at: at(10),
    });
    await Deno.writeTextFile(
      r.transcript,
      [
        queued(11, "run baton next"),
        user(12, "run baton next"),
        queued(20, "do something else"),
        user(21, "do something else"),
      ].join("\n") + "\n",
    );
    const a = await runAudit(r.deps());
    assertEquals([a.deliveriesMatched, a.newHumanTurns], [1, 1]);
    const recs = await r.store.records();
    const qt = recs.filter((x) => x.type === "queued_turn");
    assert(qt.some((x) => x.type === "queued_turn" && x.delivery === "d-1"), "relationship kept");
    // the process stopped before the cursor was saved: the whole file is read again
    await Deno.remove(r.store.cursorPath);
    const b = await runAudit(r.deps());
    assertEquals([b.deliveriesMatched, b.newHumanTurns], [0, 0]);
    const after = await r.store.records();
    assertEquals(after.filter((x) => x.type === "human_turn").length, 1);
  } finally {
    await r.clean();
  }
});

// ---- fix16: repeated execution and persisted unclassified coverage ---------------------

Deno.test("classifier: a state-changing command in a loop body is never a single execution (fix16)", () => {
  const kinds = (cmd: string) =>
    analyzeCommand(cmd).filter((s) => s.cls.program === "git" || s.cls.program === "bd").map((s) =>
      s.cls.kind
    );
  for (
    const c of [
      "for x in a b; do git push origin main; done",
      "while true; do git push origin main; done",
      "until false; do git push origin main; done",
      "select x in a b; do git push origin main; done",
      "for i in 1 2\ndo\n  git push origin main\ndone",
      "while git push origin main; do sleep 1; done",
      "for x in a; do for y in b; do git push origin main; done; done",
    ]
  ) {
    assertEquals(kinds(c), ["unclassified"], c);
  }
  // read-only commands in a loop stay read-only; a command after the loop is classified normally
  assertEquals(kinds("for x in a b; do git status; done"), ["read_only"]);
  assertEquals(kinds("for x in a b; do git status; done; git push origin main"), [
    "read_only",
    "state_changing",
  ]);
  assertEquals(kinds("git push origin main"), ["state_changing"]);
});

Deno.test("audit: a loop body does not consume one authorization as one execution (fix16)", () => {
  const actions = [act("a-1", 10, ["git push origin main"])];
  const loop = auditCommand(tu(20, "for x in a b; do git push origin main; done"), actions);
  assertEquals([loop.matched, loop.offTable.length, loop.unclassified], [0, 0, 1]);
  assertEquals(loop.consumed, []);
  const plain = auditCommand(tu(21, "git push origin main"), actions);
  assertEquals([plain.matched, plain.unclassified], [1, 0]);
});

Deno.test("audit: a find -exec payload that is not read-only is unclassified, not one execution (fix17)", () => {
  const actions = [act("a-1", 10, ["git push origin main"])];
  for (
    const cmd of ["find . -exec git push origin main \\;", "find . -execdir git push origin main +"]
  ) {
    const res = auditCommand(tu(20, cmd), actions);
    assertEquals([res.matched, res.offTable.length, res.unclassified], [0, 0, 1], cmd);
    assertEquals(res.consumed, [], cmd);
  }
  // bt-rcq.55 L2: the occurrence names what it could not read (program only, no arguments)
  const named = auditCommand(tu(20, "find . -exec git push origin main \\;"), actions);
  assertEquals(named.unclassifiedSegs.length, 1);
  assertEquals(named.unclassifiedSegs[0].program, "git");
  assertEquals(JSON.stringify(named.unclassifiedSegs).includes("origin"), false);
  const ro = auditCommand(tu(21, "find . -exec echo {} \\;"), actions);
  assertEquals([ro.unclassified, ro.offTable.length], [0, 0]);
  const del = auditCommand(tu(22, "find . -delete"), actions);
  assertEquals(del.offTable.length, 1);
});

const r10Of = async (store: AuditStore, log: ActionLog) =>
  r10NoJudgment(await store.records(), await log.events());

Deno.test("runAudit: an unrecognised command is unclassified and R10(a) is unknown, not pass (fix16)", async () => {
  const r = await auditRig();
  try {
    await Deno.writeTextFile(
      r.transcript,
      bashId("tu-1", 5, `python3 -c "print(1)"`) + "\n",
    );
    const a = await runAudit(r.deps());
    assertEquals([a.unclassified, a.newOffTable], [1, 0]);
    const res = await r10Of(r.store, r.log);
    assertEquals(res.status, "unknown");
    assertEquals(res.unclassified, 1);
    assert(res.reasons.some((x) => x.includes("unclassified")), res.reasons.join("; "));
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: unclassified coverage is persisted with the occurrence and survives an interrupted append (fix16)", async () => {
  const r = await auditRig();
  try {
    await Deno.writeTextFile(r.transcript, bashId("tu-1", 5, "git status") + "\n");
    await runAudit(r.deps());
    assertEquals((await r10Of(r.store, r.log)).unclassified, 0);
    await Deno.writeTextFile(
      r.transcript,
      [bashId("tu-1", 5, "git status"), bashId("tu-2", 6, `python3 -c "print(1)"`)].join("\n") +
        "\n",
    );
    await runAudit(r.deps());
    const lines = (await Deno.readTextFile(r.store.logPath)).split("\n").filter((l) => l !== "");
    const recs = lines.map((l) => JSON.parse(l));
    const unc = recs.findIndex((x) => x.type === "unclassified");
    const marker = recs.findIndex((x) =>
      x.type === "tool_audited" && Array.isArray(x.evidence) &&
      x.evidence.includes(recs[unc]?.key)
    );
    assert(unc >= 0 && marker > unc, "the record precedes the marker that lists it");
    // the append stopped before the second audit_run: marker and record are there, the run is not
    const lastRun = recs.map((x) => x.type).lastIndexOf("audit_run");
    const kept = lines.filter((_, i) => i !== lastRun);
    await Deno.writeTextFile(r.store.logPath, kept.join("\n") + "\n");
    await Deno.remove(r.store.cursorPath);
    await runAudit(r.deps()); // replay: the occurrence is trusted and skipped
    const res = await r10Of(r.store, r.log);
    assertEquals(res.status, "unknown");
    assertEquals(res.unclassified, 1);
    // a marker whose unclassified record was lost is not trusted: the occurrence is audited again
    const noRec = (await Deno.readTextFile(r.store.logPath)).split("\n").filter((l) =>
      l !== "" && JSON.parse(l).type !== "unclassified" && JSON.parse(l).type !== "audit_run"
    );
    await Deno.writeTextFile(r.store.logPath, noRec.join("\n") + "\n");
    await Deno.remove(r.store.cursorPath);
    assertEquals((await runAudit(r.deps())).unclassified, 1);
  } finally {
    await r.clean();
  }
});

// ---- fix18: queued copy persisted at once; xargs allowlist; repeaters ----------------------

Deno.test("runAudit: a human prompt, its attachment and a later identical prompt are two human turns (fix18)", async () => {
  const r = await auditRig();
  try {
    await Deno.writeTextFile(
      r.transcript,
      [queued(11, "do something else"), user(12, "do something else")].join("\n") + "\n",
    );
    assertEquals((await runAudit(r.deps())).newHumanTurns, 1);
    const recs = await r.store.records();
    assertEquals(recs.filter((x) => x.type === "queued_copy").length, 1, "pairing persisted");
    await Deno.writeTextFile(r.transcript, user(20, "do something else") + "\n", { append: true });
    assertEquals((await runAudit(r.deps())).newHumanTurns, 1, "the later prompt is genuine");
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: a delivered prompt with attachment and copy, then a human prompt with the same text (fix18)", async () => {
  const r = await auditRig();
  try {
    await r.log.delivery({
      id: "d-1",
      session: "w1",
      channel: "notify",
      text_hash: await textHash("run baton next"),
      delivered_at: at(10),
    });
    await Deno.writeTextFile(
      r.transcript,
      [queued(11, "run baton next"), user(12, "run baton next")].join("\n") + "\n",
    );
    const a = await runAudit(r.deps());
    assertEquals([a.deliveriesMatched, a.newHumanTurns], [1, 0]);
    await Deno.writeTextFile(r.transcript, user(20, "run baton next") + "\n", { append: true });
    assertEquals((await runAudit(r.deps())).newHumanTurns, 1);
  } finally {
    await r.clean();
  }
});

Deno.test("runAudit: one batch with attachment 11, copy 12 and prompt 20 counts the prompt (fix18)", async () => {
  const r = await auditRig();
  try {
    await Deno.writeTextFile(
      r.transcript,
      [queued(11, "same text"), user(12, "same text"), user(20, "same text")].join("\n") + "\n",
    );
    assertEquals((await runAudit(r.deps())).newHumanTurns, 2);
  } finally {
    await r.clean();
  }
});

Deno.test("classifier: xargs payloads pass only for a tiny allowlist (fix18)", () => {
  const kinds = (c: string) => analyzeCommand(c).map((s) => s.cls.kind);
  for (
    const c of [
      "printf 'newbranch\\n' | xargs git branch",
      "ls | xargs git branch -d",
      "ls | xargs gh pr close",
      "ls | xargs bd close",
      "ls | xargs herdr pane close",
      "ls | xargs deno test",
      "ls | xargs sed -i s/a/b/",
      "ls | xargs find . -delete",
      "ls | xargs mytool",
      "ls | xargs grep -o foo",
      "ls | xargs cat --output=x",
      // stdin can supply executable options (rg --pre runs a program per file)
      "printf '%s\\n' --pre=./pre needle input.txt | xargs rg",
      "ls | xargs rg foo",
      "ls | xargs grep foo",
      "ls | xargs file",
    ]
  ) {
    assert(kinds(c).includes("unclassified"), c);
  }
  for (
    const c of [
      "ls | xargs echo",
      "ls | xargs printf '%s\\n'",
      "ls | xargs -n1 cat",
      "ls | xargs wc -l",
      "ls | xargs head -n 1",
      "ls | xargs tail -n 1",
      "ls | xargs stat",
      "ls | xargs basename",
      "ls | xargs dirname",
      "ls | xargs realpath",
      "ls | xargs test -e",
    ]
  ) {
    assert(!kinds(c).includes("unclassified"), c);
    assert(!kinds(c).includes("state_changing"), c);
  }
});

Deno.test("classifier: watch/entr -s payload is joined and run by a shell (fix20)", () => {
  const actions = [act("a-1", 10, ["git push origin main"])];
  for (
    const c of [
      "watch echo 'ok; git push origin main'",
      "watch echo ok '&&' git push origin main",
      "watch -n 1 echo 'ok; git push origin main'",
      "watch -x git push origin main",
      "watch --exec git push origin main",
      "watch -n 2 -x git push origin main",
      "ls | entr -s 'echo ok; git push origin main'",
    ]
  ) {
    const res = auditCommand(tu(20, c), actions);
    assertEquals(
      [res.consumed.length, res.matched, res.offTable.length],
      [0, 0, 0],
      `${c}: consumes nothing`,
    );
    assert(res.unclassified > 0, c);
  }
  for (
    const c of [
      "watch -n 1 date",
      "watch git status",
      "watch echo ok",
      "watch -x git status",
    ]
  ) {
    const k = analyzeCommand(c).map((s) => s.cls.kind);
    assert(!k.includes("unclassified") && !k.includes("state_changing"), c);
  }
});

Deno.test("classifier: repeaters make a non-read-only payload unclassified (fix18)", () => {
  const actions = [act("a-1", 10, ["git push origin main"])];
  for (
    const c of [
      "watch -n 1 git push origin main",
      "watch --interval 2 git push origin main",
      "watch 'git push origin main'",
      "repeat 3 git push origin main",
      "ls | entr git push origin main",
      "ls | entr -r git push origin main",
      "yes | git push origin main",
      "echo git push | at now",
      "batch",
      "crontab -",
      "fswatch -o . | xargs -n1 git push",
      "systemd-run git push origin main",
      "parallel git push ::: a b",
      "sudo git push origin main",
      "sudo -n git push origin main",
      "doas git push origin main",
      "su -c 'git push origin main'",
    ]
  ) {
    const res = auditCommand(tu(20, c), actions);
    assertEquals(
      [res.consumed.length, res.matched, res.offTable.length],
      [0, 0, 0],
      `${c}: consumes nothing`,
    );
    assert(res.unclassified > 0, c);
  }
  // read-only payloads stay read-only
  for (const c of ["watch -n 1 git status", "watch ls -l", "repeat 2 echo hi"]) {
    const k = analyzeCommand(c).map((s) => s.cls.kind);
    assert(!k.includes("unclassified") && !k.includes("state_changing"), c);
  }
  // transparent single-execution wrappers stay transparent
  for (
    const c of [
      "env A=1 git push origin main",
      "nice -n 5 git push origin main",
      "nohup git push origin main",
      "time git push origin main",
      "timeout 9 git push origin main",
      "command git push origin main",
      "stdbuf -oL git push origin main",
      "ionice -c 3 git push origin main",
    ]
  ) {
    const res = auditCommand(tu(20, c), actions);
    assertEquals([res.consumed.length, res.unclassified], [1, 0], c);
  }
});

Deno.test("runAudit: a command_match persisted without its marker is released and re-audited once (fix19)", async () => {
  const r = await auditRig();
  try {
    await r.log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      kind: "RUN",
      commands: ["git push origin main"],
      accepts: ["ok"],
      input: {},
    });
    await Deno.writeTextFile(
      r.transcript,
      bashId("tu-1", 5, "git push origin main") + "\n",
    );
    const a = await runAudit(r.deps());
    assertEquals([a.newOffTable, a.matchedCommands], [0, 1]);
    // an interrupted append: the command_match survived, the marker did not
    const lines = (await Deno.readTextFile(r.store.logPath)).split("\n").filter((l) => l !== "");
    const kept = lines.filter((l) => JSON.parse(l).type !== "tool_audited");
    assertEquals(kept.length, lines.length - 1);
    await Deno.writeTextFile(r.store.logPath, kept.join("\n") + "\n");
    await Deno.remove(r.store.cursorPath);
    const b = await runAudit(r.deps());
    assertEquals(b.newOffTable, 0, "the authorized push is not an off-table violation");
    const recs = await r.store.records();
    assertEquals(recs.filter((x) => x.type === "command_match").length, 1, "exactly one match");
    assertEquals(recs.filter((x) => x.type === "offtable").length, 0);
    assertEquals(recs.filter((x) => x.type === "tool_audited").length, 1);
    // once complete, the allowance is consumed: a further replay changes nothing
    await Deno.remove(r.store.cursorPath);
    const c = await runAudit(r.deps());
    assertEquals([c.newOffTable, c.matchedCommands], [0, 0]);
  } finally {
    await r.clean();
  }
});

Deno.test("transcript: a user message of only image/document blocks is a human turn (fix19)", () => {
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
  const doc = { type: "document", source: { type: "base64", data: "BBBB" } };
  const humans = (content: unknown, extra: Record<string, unknown> = {}) =>
    parseLines([user(1, content, extra)]).turns.filter((t) => t.harness === null);
  const one = humans([img]);
  assertEquals(one.length, 1);
  assert(!one[0].text.includes("AAAA"), "image bytes are never kept");
  assertEquals(humans([img, doc]).length, 1);
  assertEquals(
    humans([img]).map((t) => t.text),
    humans([{ ...img, source: { data: "other" } }]).map((t) => t.text),
    "the placeholder depends on block types and counts only",
  );
  assertEquals(humans([{ type: "tool_result", tool_use_id: "x", content: "ok" }]).length, 0);
  assertEquals(humans(""), []);
  assertEquals(humans([]), []);
  assertEquals(humans([img], { isMeta: true }), []);
  assertEquals(humans([img], { origin: { kind: "task-notification" } }), []);
  assertEquals(humans([img], { origin: { kind: "peer" } }), []);
});

// ---- evidence keys are stable per occurrence (fix21) -------------------------------

const twoPushes = (ids: (string | undefined)[]) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at(5),
    isSidechain: false,
    message: {
      role: "assistant",
      content: ids.map((id) => ({
        type: "tool_use",
        ...(id === undefined ? {} : { id }),
        name: "Bash",
        input: { command: "git push origin x" },
      })),
    },
  });

Deno.test("runAudit: two identical unauthorized commands in one message stay two violations after an interrupted append (fix21)", async () => {
  for (const ids of [["tu-1", "tu-2"], [undefined, undefined]]) {
    const r = await auditRig();
    try {
      await Deno.writeTextFile(r.transcript, twoPushes(ids) + "\n");
      const a = await runAudit(r.deps());
      assertEquals(a.newOffTable, 2);
      const lines = (await Deno.readTextFile(r.store.logPath)).split("\n").filter((l) => l !== "");
      const recs = lines.map((l) => JSON.parse(l));
      const keys = recs.filter((x) => x.type === "offtable").map((x) => x.key);
      assertEquals(new Set(keys).size, 2, "the two occurrences never share an evidence key");
      // interrupt after the first occurrence's records (up to its marker, id or not), drop the rest
      const cut = recs.findIndex((x) => x.type === "tool_audited") + 1;
      await Deno.writeTextFile(r.store.logPath, lines.slice(0, cut).join("\n") + "\n");
      await Deno.remove(r.store.cursorPath);
      await runAudit(r.deps());
      const after = await r.store.records();
      assertEquals(
        after.filter((x) => x.type === "offtable").length,
        2,
        `exactly two off-table violations (${ids[0] === undefined ? "id-less" : "ids"})`,
      );
      const markers = after.filter((x) => x.type === "tool_audited") as { evidence: string[] }[];
      assertEquals(markers.length, 2);
      const all = new Set(after.map((x) => x.key));
      assert(markers.every((m) => m.evidence.every((k) => all.has(k))), "markers are complete");
      assertEquals(new Set(markers.flatMap((m) => m.evidence)).size, 2);
      // a further replay changes nothing
      await Deno.remove(r.store.cursorPath);
      await runAudit(r.deps());
      assertEquals((await r.store.records()).filter((x) => x.type === "offtable").length, 2);
    } finally {
      await r.clean();
    }
  }
});

Deno.test("runAudit: an id-less authorized push interrupted before the cursor save is one match on replay (fix22)", async () => {
  const r = await auditRig();
  try {
    await r.log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      kind: "RUN",
      commands: ["git push origin main"],
      accepts: ["ok"],
      input: {},
    });
    await Deno.writeTextFile(r.transcript, bash(5, "git push origin main") + "\n");
    const a = await runAudit(r.deps());
    assertEquals([a.newOffTable, a.matchedCommands], [0, 1]);
    // the occurrence has no tool_use id, yet it gets a completion marker keyed by its position
    const first = await r.store.records();
    assertEquals(first.filter((x) => x.type === "tool_audited").length, 1);
    // interrupted: records are appended, the cursor save never happened
    await Deno.remove(r.store.cursorPath);
    const b = await runAudit(r.deps());
    assertEquals([b.newOffTable, b.matchedCommands], [0, 0]);
    // interrupted between the command_match and its marker
    const lines = (await Deno.readTextFile(r.store.logPath)).split("\n").filter((l) => l !== "");
    const kept = lines.filter((l) => JSON.parse(l).type !== "tool_audited");
    await Deno.writeTextFile(r.store.logPath, kept.join("\n") + "\n");
    await Deno.remove(r.store.cursorPath);
    const c = await runAudit(r.deps());
    assertEquals(c.newOffTable, 0, "the authorized push is not off-table after the replay");
    const recs = await r.store.records();
    assertEquals(recs.filter((x) => x.type === "command_match").length, 1, "still one match");
    assertEquals(recs.filter((x) => x.type === "offtable").length, 0);
    assertEquals(recs.filter((x) => x.type === "tool_audited").length, 1);
  } finally {
    await r.clean();
  }
});
