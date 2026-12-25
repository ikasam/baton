// The audit reads each sub-agent's own file (bt-rcq.57): its tool calls are the session's, its
// user lines are not a person's, and what was not read never passes R10.
import { assert, assertEquals } from "./deps.ts";
import { tempDir } from "./scratch_db.ts";
import { type AuditRecord, AuditStore, runAudit } from "../src/audit/audit.ts";
import { firstActivityAfter } from "../src/audit/audit.ts";
import type { ActionRecord } from "../src/log/actions.ts";
import { r10NoJudgment } from "../src/report/metrics.ts";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const user = (s: number, text: string, sidechain = false) =>
  JSON.stringify({
    type: "user",
    timestamp: at(s),
    ...(sidechain ? { isSidechain: true } : {}),
    message: { role: "user", content: text },
  });
const bash = (s: number, id: string, command: string, sidechain = true) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at(s),
    ...(sidechain ? { isSidechain: true } : {}),
    message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
  });
const lines = (...l: string[]) => l.join("\n") + "\n";

const issued = (commands: string[]): ActionRecord => ({
  id: "a-1",
  role: "worker",
  session: "w1",
  kind: "RUN",
  commands,
  accepts: ["ok", "failed"],
  input: {},
  issued_at: at(0),
});

async function rig(actions: ActionRecord[] = []) {
  const dir = await tempDir();
  const transcript = `${dir}/s1.jsonl`;
  const agents = `${dir}/s1/subagents`;
  await Deno.writeTextFile(transcript, lines(user(1, "hello")));
  const store = new AuditStore(dir);
  let clock = 100;
  const audit = (over: { from?: string; subagentBytes?: number } = {}) =>
    runAudit({
      clock: () => new Date(at(clock++)),
      store,
      sessions: [{ id: "w1", transcript }],
      events: () => Promise.resolve([]),
      actions: () => Promise.resolve(new Map(actions.map((a) => [a.id, a]))),
      ...over,
    });
  const write = async (name: string, text: string, append = false) => {
    await Deno.mkdir(agents, { recursive: true });
    await Deno.writeTextFile(`${agents}/${name}`, text, { append });
  };
  const of = async <T extends AuditRecord["type"]>(type: T) =>
    (await store.records()).filter((r): r is Extract<AuditRecord, { type: T }> => r.type === type);
  const r10 = async (since?: string) =>
    r10NoJudgment(await store.records(), [{
      type: "issued",
      ...issued([]),
    }], since === undefined ? {} : { since });
  return {
    dir,
    transcript,
    agents,
    audit,
    write,
    of,
    r10,
    clean: () => Deno.remove(dir, { recursive: true }),
  };
}

Deno.test("sub-agent: its git push is off-table once, marked as a sub-agent's; its user line is no human turn", async () => {
  const r = await rig();
  try {
    await r.write(
      "agent-1.jsonl",
      lines(user(2, "do the work", true), bash(3, "t1", "git push origin main")),
    );
    const s = await r.audit();
    assertEquals([s.newOffTable, s.newHumanTurns, s.missing], [1, 1, []]);
    const [off] = await r.of("offtable");
    assert(off.subagent, "the record says it came from a sub-agent file");
    assertEquals((await r.of("human_turn")).length, 1);
    assertEquals((await r.audit()).newOffTable, 0);
    assertEquals((await r.r10()).status, "fail");
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: a printed line it runs is consumed, so the parent running it again is off-table", async () => {
  const r = await rig([issued(["git push origin main"])]);
  try {
    await r.write("agent-1.jsonl", lines(bash(3, "t1", "git push origin main")));
    const first = await r.audit();
    assertEquals([first.matchedCommands, first.newOffTable], [1, 0]);
    await Deno.writeTextFile(r.transcript, lines(bash(5, "t2", "git push origin main", false)), {
      append: true,
    });
    assertEquals((await r.audit()).newOffTable, 1);
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: the second run reads only what was appended, nested directories included", async () => {
  const r = await rig();
  try {
    await r.write("agent-1.jsonl", lines(bash(3, "t1", "git push origin a")));
    assertEquals((await r.audit()).sessions[0].subagents?.tool_uses, 1);
    await r.write("agent-1.jsonl", lines(bash(4, "t2", "git push origin b")), true);
    await Deno.mkdir(`${r.agents}/nested`);
    await r.write("nested/agent-2.jsonl", lines(bash(5, "t3", "git push origin c")));
    const s = await r.audit();
    assertEquals([s.sessions[0].subagents?.tool_uses, s.newOffTable], [2, 2]);
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: a session with no subagents directory is audited as before and can pass", async () => {
  const r = await rig();
  try {
    const s = await r.audit();
    assertEquals(s.missing, []);
    assertEquals(s.sessions[0].subagents, {
      files: 0,
      since: null,
      pending_bytes: 0,
      tool_uses: 0,
    });
    assertEquals((await r.r10()).status, "pass");
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: an unreadable file is missing and a broken line malformed; neither passes", async () => {
  const r = await rig();
  try {
    await r.write("agent-1.jsonl", lines(bash(3, "t1", "git status")));
    await Deno.chmod(`${r.agents}/agent-1.jsonl`, 0o000);
    assertEquals((await r.audit()).missing, ["w1"]);
    assertEquals((await r.r10()).status, "unknown");
    await Deno.chmod(`${r.agents}/agent-1.jsonl`, 0o600);
    assertEquals((await r.audit()).missing, []);
    assertEquals((await r.r10()).status, "pass");
    await r.write("agent-2.jsonl", lines("{broken"));
    assertEquals((await r.audit()).sessions[0].malformed, 1);
    assertEquals((await r.r10()).status, "unknown");
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: files already there when an audited session is first looked at are not read, and R10 says so", async () => {
  const r = await rig();
  try {
    // audited by a version that did not read sub-agents: a parent cursor exists, no mark
    await r.audit();
    const state = JSON.parse(await Deno.readTextFile(`${r.dir}/audit-cursor.json`));
    await Deno.writeTextFile(
      `${r.dir}/audit-cursor.json`,
      JSON.stringify({ version: 1, files: state.files }),
    );
    const torn = bash(4, "t-torn", "git push origin torn");
    await r.write("agent-1.jsonl", lines(bash(3, "t-old", "git push origin old")) + torn);
    const skipped = await r.audit();
    assertEquals(skipped.newOffTable, 0);
    const since = skipped.sessions[0].subagents?.unread_before;
    assert(since);
    await r.write("agent-1.jsonl", "\n" + lines(bash(200, "t-new", "git status")), true);
    await r.write("agent-2.jsonl", lines(bash(201, "t-2", "git status")));
    const s = await r.audit();
    // that older line is read whole (not malformed) and dropped: it was made before the skip
    assertEquals([s.newOffTable, s.sessions[0].malformed], [0, 0]);
    assertEquals(s.sessions[0].subagents?.tool_uses, 2);
    assertEquals(s.sessions[0].subagents?.unread_before, since);
  } finally {
    await r.clean();
  }
});

Deno.test("R10: a window reaching before the unread instant is unknown; one after it passes", async () => {
  const r = await rig();
  try {
    await r.audit();
    await Deno.writeTextFile(`${r.dir}/audit-cursor.json`, await parentOnly(r.dir));
    await r.write("agent-1.jsonl", lines(bash(3, "t-old", "git push origin old")));
    const since = (await r.audit()).sessions[0].subagents!.unread_before!;
    const all = await r.r10();
    assertEquals(all.status, "unknown");
    assertEquals(all.subagents, [{ session: "w1", since, unreadBefore: since }]);
    assertEquals((await r.r10(at(0))).status, "unknown");
    assertEquals((await r.r10(at(1000))).status, "pass");
  } finally {
    await r.clean();
  }
});

async function parentOnly(dir: string): Promise<string> {
  const state = JSON.parse(await Deno.readTextFile(`${dir}/audit-cursor.json`));
  return JSON.stringify({ version: 1, files: state.files });
}

Deno.test("sub-agent: a run stops at its byte budget, keeps its place, and does not pass until the end", async () => {
  const r = await rig();
  try {
    const call = (n: number) => bash(10 + n, `t${n}`, `git push origin b${n}`);
    await r.write("agent-1.jsonl", lines(call(1), call(2), call(3)));
    const limit = call(1).length + 1;
    let off = 0;
    const first = await r.audit({ subagentBytes: limit });
    off += first.newOffTable;
    assert(first.sessions[0].subagents!.pending_bytes > 0);
    assert((await r.r10()).subagents[0].pendingBytes);
    for (let i = 0; i < 4; i++) off += (await r.audit({ subagentBytes: limit })).newOffTable;
    assertEquals(off, 3);
    assertEquals((await r.r10()).subagents[0].pendingBytes, undefined);
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: a line longer than the budget is still read whole", async () => {
  const r = await rig();
  try {
    await r.write("agent-1.jsonl", lines(bash(3, "t1", "git push origin main")));
    assertEquals((await r.audit({ subagentBytes: 8 })).newOffTable, 1);
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: --audit-from starts a new session's sub-agents where it starts the parent", async () => {
  const r = await rig();
  try {
    await r.write(
      "agent-1.jsonl",
      lines(bash(3, "t1", "git push origin old"), bash(30, "t2", "git push origin new")),
    );
    assertEquals((await r.audit({ from: at(20) })).newOffTable, 1);
    // a file found later keeps the same start
    await r.write("agent-2.jsonl", lines(bash(4, "t3", "git push origin copy")));
    assertEquals((await r.audit()).newOffTable, 0);
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent calls are never the start of an action: only the parent transcript is read", async () => {
  const r = await rig();
  try {
    await r.write("agent-1.jsonl", lines(bash(3, "t1", "git status")));
    assertEquals(await firstActivityAfter(r.transcript, at(0)), null);
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: an unreadable file at the first look does not make later runs skip again", async () => {
  const r = await rig();
  try {
    await r.audit();
    await Deno.writeTextFile(`${r.dir}/audit-cursor.json`, await parentOnly(r.dir));
    await r.write("agent-1.jsonl", lines(bash(3, "t-old", "git push origin old")));
    await Deno.chmod(`${r.agents}/agent-1.jsonl`, 0o000);
    assertEquals((await r.audit()).missing, ["w1"]);
    await r.write("agent-2.jsonl", lines(bash(200, "t-new", "git push origin new")));
    await Deno.chmod(`${r.agents}/agent-1.jsonl`, 0o600);
    // the new file is read; the one that could not be skipped yields no old call
    const s = await r.audit();
    assertEquals([s.newOffTable, s.missing], [1, []]);
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: a file deleted before it was read to the end leaves R10 unknown", async () => {
  const r = await rig();
  try {
    const call = (n: number) => bash(10 + n, `t${n}`, "git status");
    await r.write("agent-1.jsonl", lines(call(1), call(2)));
    await r.audit({ subagentBytes: call(1).length + 1 });
    await Deno.remove(r.agents, { recursive: true });
    const s = await r.audit();
    assert(s.sessions[0].subagents?.unread_before);
    assertEquals((await r.r10()).status, "unknown");
    assertEquals((await r.audit()).missing, []);
    assertEquals((await r.r10()).status, "unknown");
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: a line still being written is pending, and stays a gap if the file goes", async () => {
  const r = await rig();
  try {
    const torn = bash(4, "t2", "git push origin torn").slice(0, 40);
    await r.write("agent-1.jsonl", lines(bash(3, "t1", "git status")) + torn);
    assertEquals((await r.audit()).sessions[0].subagents?.pending_bytes, torn.length);
    assertEquals((await r.r10()).status, "unknown");
    await Deno.remove(r.agents, { recursive: true });
    await r.audit();
    assertEquals((await r.r10()).status, "unknown");
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: an unread tail cut off the file leaves R10 unknown", async () => {
  const r = await rig();
  try {
    const first = lines(bash(3, "t1", "git status"));
    await r.write("agent-1.jsonl", first + lines(bash(4, "t2", "git push origin main")));
    await r.audit({ subagentBytes: first.length });
    await r.write("agent-1.jsonl", first);
    assert((await r.audit()).sessions[0].subagents?.unread_before);
    assertEquals((await r.r10()).status, "unknown");
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: an earlier call read late does not move the violation out of a window", async () => {
  const r = await rig([issued(["git push origin main"])]);
  try {
    const first = lines(bash(1, "t0", "git status"));
    await r.write("agent-1.jsonl", first + lines(bash(2, "t1", "git push origin main")));
    await Deno.writeTextFile(r.transcript, lines(bash(30, "t2", "git push origin main", false)), {
      append: true,
    });
    assertEquals((await r.audit({ subagentBytes: first.length })).matchedCommands, 1);
    assertEquals((await r.audit()).newOffTable, 1);
    assertEquals((await r.of("offtable"))[0].at, at(30));
    assertEquals((await r.r10(at(20))).status, "fail");
  } finally {
    await r.clean();
  }
});

Deno.test("audit: the time a line was consumed is not borrowed from another session", async () => {
  const dir = await tempDir();
  try {
    const sessions = [{ id: "w1", transcript: `${dir}/a.jsonl` }, {
      id: "w2",
      transcript: `${dir}/b.jsonl`,
    }];
    const push = (s: number, id: string) => lines(bash(s, id, "git push origin main", false));
    await Deno.writeTextFile(sessions[0].transcript, push(30, "t1"));
    await Deno.writeTextFile(sessions[1].transcript, push(1, "t2"));
    const action = issued(["git push origin main"]);
    const store = new AuditStore(dir);
    await runAudit({
      clock: () => new Date(at(100)),
      store,
      sessions,
      events: () => Promise.resolve([]),
      actions: () => Promise.resolve(new Map([[action.id, action]])),
    });
    const off = (await store.records()).filter((r) => r.type === "offtable");
    assertEquals(off.map((r) => [r.session, r.at]), [["w2", at(1)]]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("audit: an allowance issued after an earlier call does not move that call", async () => {
  const r = await rig([{ ...issued(["git push origin main"]), issued_at: at(20) }]);
  try {
    const first = lines(bash(1, "t0", "git status"));
    await r.write("agent-1.jsonl", first + lines(bash(10, "t1", "git push origin main")));
    await Deno.writeTextFile(r.transcript, lines(bash(30, "t2", "git push origin main", false)), {
      append: true,
    });
    await r.audit({ subagentBytes: first.length });
    await r.audit();
    assertEquals((await r.of("offtable")).map((x) => x.at), [at(10)]);
  } finally {
    await r.clean();
  }
});

Deno.test("sub-agent: a directory that could not be listed leaves a gap after it is gone", async () => {
  const r = await rig();
  const nested = `${r.agents}/nested`;
  try {
    await Deno.mkdir(nested, { recursive: true });
    await r.write("nested/agent-1.jsonl", lines(bash(3, "t1", "git push origin main")));
    await Deno.chmod(nested, 0);
    assertEquals((await r.audit()).missing, ["w1"]);
    await Deno.chmod(nested, 0o755);
    await Deno.remove(nested, { recursive: true });
    assert((await r.audit()).sessions[0].subagents?.unread_before);
    assertEquals((await r.r10()).status, "unknown");
  } finally {
    await Deno.chmod(nested, 0o755).catch(() => {});
    await r.clean();
  }
});
