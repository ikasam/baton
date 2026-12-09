// L2 gap of the pilot acceptance (bt-rcq.17): a session that registers itself (the orchestrator's
// `next`) records the id Claude Code gives it, so the audit finds its transcript. Claude Code sets
// CLAUDE_CODE_SESSION_ID; baton's own env name is CLAUDE_SESSION_ID, which wins when both are set.

import { assertEquals } from "./deps.ts";
import { type CliContext, withClaudeSessionId } from "../src/cli/main.ts";
import { claudeTranscriptPath } from "../src/audit/transcript.ts";

const ctxWith = (env: Record<string, string>): CliContext =>
  ({
    out: () => {},
    err: () => {},
    env: (n) => env[n],
    clock: () => new Date(0),
    newId: () => "x",
    makeStore: () => {
      throw new Error("no store");
    },
  }) as CliContext;

Deno.test("claude session id: CLAUDE_CODE_SESSION_ID stands in for CLAUDE_SESSION_ID; the latter wins; others pass through", () => {
  const code = withClaudeSessionId(ctxWith({ CLAUDE_CODE_SESSION_ID: "abc", HOME: "/h" }));
  assertEquals(code.env("CLAUDE_SESSION_ID"), "abc");
  assertEquals(code.env("HOME"), "/h");
  assertEquals(code.env("BATON_HOME"), undefined);
  const both = withClaudeSessionId(
    ctxWith({ CLAUDE_SESSION_ID: "own", CLAUDE_CODE_SESSION_ID: "abc" }),
  );
  assertEquals(both.env("CLAUDE_SESSION_ID"), "own");
  assertEquals(withClaudeSessionId(ctxWith({})).env("CLAUDE_SESSION_ID"), undefined);
  // an empty baton variable does not hide the one Claude Code sets
  const empty = withClaudeSessionId(
    ctxWith({ CLAUDE_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "abc" }),
  );
  assertEquals(empty.env("CLAUDE_SESSION_ID"), "abc");
  // the id is what the audit builds the transcript path from
  assertEquals(
    claudeTranscriptPath("/c", "/w/p", code.env("CLAUDE_SESSION_ID")!),
    "/c/projects/-w-p/abc.jsonl",
  );
});
