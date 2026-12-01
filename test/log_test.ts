import { assert, assertEquals, assertRejects } from "./deps.ts";
import { ActionLog } from "../src/log/actions.ts";
import { defaultStateDir, type SessionRecord, SessionRegistry } from "../src/log/sessions.ts";
import { tempDir } from "./scratch_db.ts";

function fakeClock(): () => Date {
  let n = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, n++));
}

const base = {
  id: "a-1",
  role: "worker",
  session: "w1",
  kind: "RUN" as const,
  task: "t-1",
  commands: ["baton task start t-1 --session w1"],
  accepts: ["ok", "failed"],
  input: { tasks: [] },
};

Deno.test("action log is append-only: earlier bytes never change", async () => {
  const dir = await tempDir();
  try {
    const log = new ActionLog(`${dir}/sub/actions.jsonl`, fakeClock());
    await log.issue(base);
    const first = await Deno.readTextFile(`${dir}/sub/actions.jsonl`);
    await log.started("a-1");
    await log.done("a-1", "ok");
    await log.exec({ id: "a-1", session: "w1", command: "baton task start t-1", ok: true });
    const all = await Deno.readTextFile(`${dir}/sub/actions.jsonl`);
    assert(all.startsWith(first), "an earlier line was rewritten");
    assertEquals(all.trim().split("\n").length, 4);
    const a = (await log.actions()).get("a-1")!;
    assertEquals([a.issued_at, a.started_at, a.done_at, a.result], [
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:01.000Z",
      "2026-01-01T00:00:02.000Z",
      "ok",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("openAction: latest undone action of the session; first done wins", async () => {
  const dir = await tempDir();
  try {
    const log = new ActionLog(`${dir}/actions.jsonl`, fakeClock());
    assertEquals(await log.openAction("w1"), null);
    await log.issue(base);
    await log.issue({ ...base, id: "a-2", session: "w2" });
    assertEquals((await log.openAction("w1"))?.id, "a-1");
    await log.done("a-1", "ok");
    await log.done("a-1", "failed"); // a second report must not overwrite the first
    assertEquals(await log.openAction("w1"), null);
    assertEquals((await log.actions()).get("a-1")?.result, "ok");
    assertEquals((await log.openAction("w2"))?.id, "a-2");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a torn last line is ignored, a corrupt middle line is an error", async () => {
  const dir = await tempDir();
  try {
    const path = `${dir}/actions.jsonl`;
    const log = new ActionLog(path, fakeClock());
    await log.issue(base);
    await Deno.writeTextFile(path, '{"type":"done","id":"a-1"', { append: true });
    assertEquals((await log.events()).length, 1);
    await Deno.writeTextFile(path, '\n{"type":"started","id":"a-1","started_at":"x"}\n', {
      append: true,
    });
    await assertRejects(() => log.events(), Error, "corrupt");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an append after a torn tail is terminated, not glued; earlier bytes stay", async () => {
  const dir = await tempDir();
  try {
    const path = `${dir}/actions.jsonl`;
    const log = new ActionLog(path, fakeClock());
    await log.issue(base);
    await Deno.writeTextFile(path, '{"type":"done","id":"a-1"', { append: true });
    const before = await Deno.readTextFile(path);
    await log.done("a-1", "ok"); // the append after the crash
    await log.exec({ id: "a-1", session: "w1", command: "x", ok: true });
    const after = await Deno.readTextFile(path);
    assert(after.startsWith(before), "an earlier byte was rewritten");
    const evs = await log.events(); // must not throw
    assertEquals(evs.map((e) => e.type), ["issued", "done", "exec"]);
    assertEquals((await log.actions()).get("a-1")?.result, "ok");
    // genuine mid-file corruption is still an error
    await Deno.writeTextFile(path, 'garbage\n{"type":"exec"}\n', { append: true });
    await assertRejects(() => log.events(), Error, "corrupt");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("two appenders repairing the same torn tail leave a harmless extra marker", async () => {
  const dir = await tempDir();
  try {
    const path = `${dir}/actions.jsonl`;
    const log = new ActionLog(path, fakeClock());
    await log.issue(base);
    await Deno.writeTextFile(path, '{"type":"done","id":"a-1"', { append: true });
    await log.done("a-1", "ok");
    await Deno.writeTextFile(path, '{"type":"torn_tail_terminated"}\n', { append: true });
    await log.exec({ id: "a-1", session: "w1", command: "x", ok: true });
    assertEquals((await log.events()).map((e) => e.type), ["issued", "done", "exec"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a complete record lacking only its newline gets just a newline", async () => {
  const dir = await tempDir();
  try {
    const path = `${dir}/actions.jsonl`;
    const log = new ActionLog(path, fakeClock());
    await log.issue(base);
    await Deno.writeTextFile(path, '{"type":"started","id":"a-1","started_at":"t"}', {
      append: true,
    });
    await log.done("a-1", "ok");
    assertEquals((await log.events()).map((e) => e.type), ["issued", "started", "done"]);
    assert(!(await Deno.readTextFile(path)).includes("torn"), "no marker for a complete record");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const rec: SessionRecord = {
  id: "w1",
  runtime: "herdr",
  handle: "pane-1",
  cwd: "/work",
  env: { A: "1" },
  model: "m",
  agent_definition: "worker",
  role: "worker",
  state: "working",
};

Deno.test("sessions.json is replaced atomically and keeps other sessions", async () => {
  const dir = await tempDir();
  try {
    const path = `${dir}/state/sessions.json`;
    const reg = new SessionRegistry(path);
    assertEquals(await reg.list(), []);
    await reg.upsert(rec);
    await reg.upsert({ ...rec, id: "w2", state: "stopped" });
    await reg.upsert({ ...rec, state: "waiting" });
    assertEquals((await reg.get("w1"))?.state, "waiting");
    assertEquals((await reg.get("w2"))?.state, "stopped");
    assertEquals((await reg.list()).length, 2);
    const leftovers = [...Deno.readDirSync(`${dir}/state`)].map((e) => e.name);
    assertEquals(leftovers, ["sessions.json"], "no temp file may remain");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("concurrent upserts of different ids (two instances, one file) keep both records", async () => {
  const dir = await tempDir();
  try {
    const path = `${dir}/sessions.json`;
    const fast = {
      sleep: () => new Promise<void>((r) => setTimeout(r, 1)),
      pollMs: 1,
      polls: 5000,
    };
    for (let round = 0; round < 20; round++) {
      const a = new SessionRegistry(path, fast);
      const b = new SessionRegistry(path, fast);
      await Promise.all([
        a.upsert({ ...rec, id: `a${round}` }),
        b.upsert({ ...rec, id: `b${round}` }),
      ]);
    }
    const ids = (await new SessionRegistry(path).list()).map((r) => r.id);
    assertEquals(ids.length, 40);
    assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), ["sessions.json"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("registry lock: a live holder times out with a clear error; a dead one is taken over", async () => {
  const dir = await tempDir();
  try {
    const path = `${dir}/sessions.json`;
    Deno.mkdirSync(`${path}.lock`);
    Deno.writeTextFileSync(`${path}.lock/owner`, JSON.stringify({ pid: 4242, token: "t" }));
    const live = new SessionRegistry(path, {
      isAlive: () => true,
      polls: 3,
      sleep: () => Promise.resolve(),
    });
    await assertRejects(() => live.upsert(rec), Error, "could not take the lock");
    assertEquals(await live.list(), []);
    const dead = new SessionRegistry(path, { isAlive: () => false });
    await dead.upsert(rec);
    assertEquals((await dead.list()).length, 1);
    assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), ["sessions.json"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a failing registry operation elsewhere leaves this file intact and no temp file", async () => {
  const dir = await tempDir();
  try {
    const path = `${dir}/sessions.json`;
    const reg = new SessionRegistry(path);
    await reg.upsert(rec);
    const before = await Deno.readTextFile(path);
    // a registry whose path is a directory cannot work; it must fail without damage
    const bad = new SessionRegistry(`${dir}/isdir`);
    await Deno.mkdir(`${dir}/isdir`);
    await assertRejects(() => bad.upsert(rec));
    assertEquals(await Deno.readTextFile(path), before);
    const names = [...Deno.readDirSync(dir)].map((e) => e.name).sort();
    assertEquals(names, ["isdir", "sessions.json"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("default state dir: BATON_HOME, else HOME/.local/state/baton, nothing created", () => {
  assertEquals(
    defaultStateDir((n) => ({ BATON_HOME: "/x", HOME: "/h" } as Record<string, string>)[n]),
    "/x",
  );
  assertEquals(
    defaultStateDir((n) => ({ HOME: "/h" } as Record<string, string>)[n]),
    "/h/.local/state/baton",
  );
});
