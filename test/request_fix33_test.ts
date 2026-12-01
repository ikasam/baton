// fix33: the RECEIVE new_request instruction needs no file: `baton done` takes the criteria and the
// due inline, so following the printed instruction is never an off-table command (R10).

import { assert, assertEquals } from "./deps.ts";
import { type ActionRecord } from "../src/log/actions.ts";
import { auditCommand } from "../src/audit/audit.ts";
import { AuditStore } from "../src/audit/audit.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { handleReceiveDone } from "../src/request/done.ts";
import { newRequestCommand } from "../src/request/receive.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { tempDir } from "./scratch_db.ts";

const summary = {
  newHumanTurns: 0,
  newOffTable: 0,
  matchedCommands: 0,
  unclassified: 0,
  deliveriesMatched: 0,
  missing: [],
  sessions: [],
};

async function printedReceive() {
  const stateDir = await tempDir();
  const out: string[] = [];
  let tick = 0;
  const ctx: CliContext = {
    out: (l) => out.push(l),
    err: () => {},
    env: (n) => n === "HOME" ? "/nonexistent-home" : undefined,
    clock: () => new Date(Date.UTC(2030, 0, 1, 0, tick++)),
    newId: () => "a-1",
    makeStore: (o) => new BeadsStore(o),
    runAudit: () => Promise.resolve(summary),
  };
  await new AuditStore(stateDir).append([{
    type: "human_turn",
    key: "t1",
    session: "o1",
    at: "2029-12-31T00:00:00.000Z",
    text_hash: "h",
    source: "user",
    request: null,
  }]);
  const code = await run([
    "next",
    "--as",
    "orchestrator",
    "--session",
    "o1",
    "--state-dir",
    stateDir,
  ], ctx);
  return { stateDir, out, code };
}

Deno.test("the printed RECEIVE instruction has no file and no redirection; its audit is clean", async () => {
  const p = await printedReceive();
  try {
    assertEquals(p.code, 0);
    const text = p.out.join("\n");
    assert(text.startsWith("ACTION RECEIVE t1"), text);
    assert(!text.includes("--file"), text);
    assert(!/\.json|\/tmp\/|printf|> ?\S/.test(text.replace(/<[^>\n]*>/g, "")), text);
    const json = JSON.parse(p.out.at(-1)!);
    assert(json.done.startsWith("baton done a-1 --result new_request --criteria="), json.done);
    assert(json.done.includes("--due ") && json.done.includes("--state-dir "), json.done);
    assertEquals(json.commands, []);
    // the agent fills the two placeholders and runs the line: an open RECEIVE action, zero off-table
    const filled = json.done.replace("CRITERIA_TEXT", "all green").replace(
      "DUE_RFC3339",
      "2030-02-01T00:00:00+09:00",
    );
    const action = {
      id: "a-1",
      role: "orchestrator",
      session: "o1",
      kind: "RECEIVE",
      commands: [],
      accepts: ["new_request"],
      input: {},
      issued_at: "2030-01-01T00:00:00.000Z",
    } as ActionRecord;
    for (const c of [json.done, filled]) {
      const r = auditCommand({ at: "2030-01-01T00:05:00.000Z", tool: "Bash", command: c }, [
        action,
      ]);
      assertEquals([r.offTable.length, r.matched], [0, 1], c);
    }
  } finally {
    await Deno.remove(p.stateDir, { recursive: true });
  }
});

Deno.test("criteria with quotes, newlines and a leading dash round-trip through the shell", async () => {
  const criteria = '-it\'s "quoted"\nsecond line $HOME `x` ; rm';
  const due = "2030-02-01T00:00:00+09:00";
  const line = newRequestCommand("a-1", criteria, due);
  assertEquals(
    auditCommand({ at: "2030-01-01T00:05:00.000Z", tool: "Bash", command: line }, []).offTable
      .length,
    0,
  );
  // POSIX word splitting of the words after `baton done` (the test runner may not spawn a shell):
  // outside quotes whitespace separates words and `\x` is x; inside '...' everything is literal.
  const words: string[] = [];
  let cur: string | undefined;
  let quoted = false;
  const rest = line.slice("baton done ".length);
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (quoted) {
      if (c === "'") quoted = false;
      else cur += c;
    } else if (c === "'") {
      quoted = true;
      cur ??= "";
    } else if (c === "\\") cur = (cur ?? "") + rest[++i];
    else if (/\s/.test(c)) {
      if (cur !== undefined) words.push(cur);
      cur = undefined;
    } else cur = (cur ?? "") + c;
  }
  if (cur !== undefined) words.push(cur);
  assertEquals(words, ["a-1", "--result", "new_request", `--criteria=${criteria}`, "--due", due]);
  // and baton accepts what the shell produced
  let got: { criteria: string; due: string } | undefined;
  const deps = {
    log: {
      exec: async () => {},
      events: () => Promise.resolve([{ type: "receive_class", action: "a-1" }]),
    },
    stateDir: "x",
    requestStore: () => ({
      receive: (v: { criteria: string; due: string }) => {
        got = v;
        return Promise.resolve({ ok: true, view: { id: "r-1", state: { st: "Received" } } });
      },
    }),
    readFile: () => Promise.resolve(""),
  };
  const a = { id: "a-1", session: "o1", refs: ["t1"] } as unknown as ActionRecord;
  const out = await handleReceiveDone(
    deps as never,
    a,
    "new_request",
    undefined,
    { criteria: words[3].slice("--criteria=".length), due: words[5] },
  );
  assert(out.ok, JSON.stringify(out));
  assertEquals([got?.criteria, got?.due], [criteria, due]);
});

Deno.test("inline new_request is validated: criteria non-empty and capped, due strict RFC 3339", async () => {
  const deps = {
    log: { exec: async () => {}, events: () => Promise.resolve([]) },
    stateDir: "x",
    requestStore: () => {
      throw new Error("must not be reached");
    },
    readFile: () => Promise.resolve(""),
  };
  const a = { id: "a-1", session: "o1", refs: ["t1"] } as unknown as ActionRecord;
  const due = "2030-02-01T00:00:00Z";
  const go = (inline: { criteria?: string; due?: string }, file?: string) =>
    handleReceiveDone(deps as never, a, "new_request", file, inline);
  assertEquals((await go({ criteria: "  ", due })).ok, false);
  assertEquals((await go({ criteria: "x".repeat(5000), due })).ok, false);
  assertEquals((await go({ criteria: "ok", due: "2030-02-01" })).ok, false);
  assertEquals((await go({ criteria: "ok", due: "2030-02-01T00:00:00" })).ok, false);
  assertEquals((await go({ criteria: "ok" })).ok, false);
  assertEquals((await go({ criteria: "ok", due }, "f.json")).ok, false);
  const other = await handleReceiveDone(deps as never, a, "other", undefined, { criteria: "x" });
  assertEquals(other.ok, false);
});
