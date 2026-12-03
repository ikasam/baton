import { assert, assertEquals, assertRejects } from "./deps.ts";
import type { SessionRecord } from "../src/log/sessions.ts";
import {
  agentName,
  HerdrAdapter as BaseAdapter,
  type HerdrOptions,
  type HerdrRecord,
  type SessionStore,
} from "../src/runtime/herdr/adapter.ts";

/** Every test adapter gets its own lock directory under `.scratch` (the only writable place). */
class HerdrAdapter extends BaseAdapter {
  constructor(o: HerdrOptions) {
    super({
      lockDir: `.scratch/test-locks/${crypto.randomUUID()}`,
      isAlive: () => true,
      ...o,
    });
  }
}
import type { Runner, RunResult } from "../src/runtime/herdr/run.ts";
import {
  containsExpected,
  dialogLines,
  OMITTED,
  stripInputBox,
} from "../src/runtime/herdr/screen.ts";

const dir = new URL("../src/runtime/herdr/testdata/", import.meta.url);
const fx = (name: string) => Deno.readTextFileSync(new URL(name, dir));
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr });

/** A recorded fake `herdr`: routes are matched on the leading args; calls are kept. */
function fakeHerdr(routes: Record<string, () => RunResult>) {
  const calls: string[][] = [];
  const run: Runner = (args) => {
    calls.push([...args]);
    for (const [prefix, f] of Object.entries(routes)) {
      if (args.join(" ").startsWith(prefix)) return Promise.resolve(f());
    }
    return Promise.resolve(fail('{"error":{"code":"unrouted","message":"no route"}}'));
  };
  return { run, calls };
}

function memStore(initial: SessionRecord[] = []): SessionStore & { rows: SessionRecord[] } {
  const rows = [...initial];
  return {
    rows,
    get: (id) => Promise.resolve(rows.find((r) => r.id === id) ?? null),
    list: () => Promise.resolve([...rows]),
    upsert: (rec) => {
      const i = rows.findIndex((r) => r.id === rec.id);
      if (i >= 0) rows[i] = rec;
      else rows.push(rec);
      return Promise.resolve();
    },
  };
}

const noSleep = () => Promise.resolve();
const policy = { backoffMs: [1, 1, 1], confirmGapMs: 1 };
const UUID = "11111111-1111-4111-8111-111111111111";

// --- screen reading ------------------------------------------------------------

Deno.test("screen: the input box (placeholder) is replaced, not shown", () => {
  const [out, found] = stripInputBox(fx("screen_agent_idle.txt"));
  assert(found);
  assert(out.includes(OMITTED));
  assert(!out.includes("run the linter"));
});

Deno.test("screen: a numbered dialog is found; an input box is not a dialog", () => {
  assertEquals(dialogLines(fx("screen_agent_dialog.txt")).some((l) => l.includes("1. Yes")), true);
  assertEquals(dialogLines(fx("screen_agent_idle.txt")), []);
  assertEquals(dialogLines(fx("screen_shell.txt")), []);
});

Deno.test("screen: expected text inside the input box or a dialog does not count as received", () => {
  assert(!containsExpected(fx("screen_agent_idle.txt"), "run the linter on the whole repo"));
  assert(containsExpected(fx("screen_agent_idle.txt"), "The change is in place"));
  assert(!containsExpected(fx("screen_agent_swallowed.txt"), "Do you want to proceed?"));
});

// --- state mapping -------------------------------------------------------------

/** A record this adapter wrote for the pane `w1:pD9`, created as `launch`. */
const recordOf = (launch: "agent" | "shell", extra: Partial<HerdrRecord> = {}): HerdrRecord => ({
  id: UUID,
  runtime: "herdr",
  handle: "w1:pD9",
  cwd: "/work/repo",
  env: {},
  model: "sonnet",
  agent_definition: "worker-agents:dispatch-worker",
  role: "worker",
  state: "working",
  launch,
  tab_id: "w1:tCK",
  ...extra,
});

const stateOf = async (
  routes: Record<string, () => RunResult>,
  store: SessionStore = memStore([recordOf("shell")]),
) => {
  const h = fakeHerdr(routes);
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
  return await a.state("w1:pD9");
};

Deno.test("state: a missing pane is absent", async () => {
  assertEquals(
    await stateOf({ "pane get": () => fail(fx("pane_not_found.stderr.json")) }),
    "absent",
  );
});

Deno.test("state: agent working / idle / dialog / blocked / unknown", async () => {
  const get = (f: string) => ({ "pane get": () => ok(fx(f)) });
  assertEquals(await stateOf(get("pane_get_agent_working.json")), "working");
  assertEquals(
    await stateOf({
      ...get("pane_get_agent_idle.json"),
      "pane read": () => ok(fx("screen_agent_idle.txt")),
    }),
    "idle",
  );
  // herdr says done, but the screen shows a dialog it did not recognise
  assertEquals(
    await stateOf({
      ...get("pane_get_agent_idle.json"),
      "pane read": () => ok(fx("screen_agent_dialog.txt")),
    }),
    "dialog",
  );
  const blocked = fx("pane_get_agent_idle.json").replace('"done"', '"blocked"');
  assertEquals(await stateOf({ "pane get": () => ok(blocked) }), "dialog");
  const unk = fx("pane_get_agent_idle.json").replace('"done"', '"unknown"');
  assertEquals(
    await stateOf({
      "pane get": () => ok(unk),
      "pane read": () => ok(fx("screen_agent_idle.txt")),
    }),
    "unknown",
  );
  const notReady = fx("pane_get_agent_idle.json").replace(
    '"interactive_ready": true',
    '"interactive_ready": false',
  );
  assertEquals(await stateOf({ "pane get": () => ok(notReady) }), "starting");
});

Deno.test("state: a bare shell is idle at its prompt, working under a command, starting when blank", async () => {
  const shell = { "pane get": () => ok(fx("pane_get_shell.json")) };
  assertEquals(
    await stateOf({
      ...shell,
      "pane process-info": () => ok(fx("process_info_shell.json")),
      "pane read": () => ok(fx("screen_shell.txt")),
    }),
    "idle",
  );
  assertEquals(
    await stateOf({ ...shell, "pane process-info": () => ok(fx("process_info_busy.json")) }),
    "working",
  );
  assertEquals(
    await stateOf({
      ...shell,
      "pane process-info": () => ok(fx("process_info_shell.json")),
      "pane read": () => ok(""),
    }),
    "starting",
  );
});

Deno.test("state: a herdr failure other than not-found is unknown", async () => {
  assertEquals(await stateOf({ "pane get": () => fail("boom") }), "unknown");
});

// --- create / resume -----------------------------------------------------------

const env = { BEADS_DIR: "/work/repo/.beads", BEADS_ACTOR: "worker-1" };
const spec = {
  id: UUID,
  cwd: "/work/repo",
  env,
  model: "sonnet",
  agent_definition: "worker-agents:dispatch-worker",
  role: "worker",
};
const creating = (extra: Record<string, () => RunResult> = {}) => ({
  "tab create": () => ok(fx("tab_create.json")),
  "agent start": () => ok('{"id":"x","result":{}}'),
  ...extra,
});

Deno.test("create: tab with cwd and env, agent started in that pane, L6 written", async () => {
  const h = fakeHerdr(creating());
  const store = memStore();
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
  const { record } = await a.create(spec);
  assertEquals(h.calls[0], [
    "tab",
    "create",
    "--cwd",
    "/work/repo",
    "--label",
    `worker: ${UUID}`,
    "--env",
    "BEADS_DIR=/work/repo/.beads",
    "--env",
    "BEADS_ACTOR=worker-1",
    "--no-focus",
  ]);
  assertEquals(h.calls[1], [
    "agent",
    "start",
    agentName(UUID),
    "--kind",
    "claude",
    "--pane",
    "w1:pD9",
    "--",
    "--session-id",
    UUID,
    "--model",
    "sonnet",
    "--agent",
    "worker-agents:dispatch-worker",
  ]);
  assertEquals(record.handle, "w1:pD9");
  assertEquals(record.runtime, "herdr");
  assertEquals(store.rows, [record]);
});

Deno.test("create: idempotent per session id while the session is live", async () => {
  const h = fakeHerdr(creating({
    "pane get": () => ok(fx("pane_get_agent_working.json")),
  }));
  const store = memStore();
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
  await a.create(spec);
  const before = h.calls.length;
  const second = await a.create(spec);
  assertEquals(second.record.handle, "w1:pD9");
  assertEquals(h.calls.slice(before).map((c) => c[0] + " " + c[1]), ["pane get"]);
});

Deno.test("create: a shell launch starts no agent", async () => {
  const h = fakeHerdr(creating());
  const a = new HerdrAdapter({ store: memStore(), run: h.run, sleep: noSleep });
  await a.create({ ...spec, launch: "shell" });
  assertEquals(h.calls.map((c) => c[0] + " " + c[1]), ["tab create"]);
});

Deno.test("create: when the agent does not start, the tab it made is closed and nothing is written", async () => {
  const h = fakeHerdr(creating({
    "agent start": () =>
      fail('{"error":{"code":"agent_not_ready","message":"blocked at startup"}}'),
    "tab close": () => ok("{}"),
  }));
  const store = memStore();
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
  await assertRejects(() => a.create(spec), Error, "agent_not_ready");
  assertEquals(h.calls.at(-1), ["tab", "close", "w1:tCK"]);
  assertEquals(store.rows, []);
});

const stopped: SessionRecord = {
  ...spec,
  agent_definition: spec.agent_definition,
  runtime: "herdr",
  handle: "w1:pOLD",
  env,
  state: "stopped",
};

Deno.test("resume: env is restored exactly; only PATH and HOME come from the process", async () => {
  const h = fakeHerdr(creating({
    "pane get w1:pOLD": () => fail(fx("pane_not_found.stderr.json")),
  }));
  const store = memStore([stopped]);
  const procEnv: Record<string, string> = {
    PATH: "/usr/bin",
    HOME: "/h",
    AWS_SECRET_ACCESS_KEY: "leak-me-not",
  };
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep, getEnv: (k) => procEnv[k] });
  const rec = await a.resume("w1:pOLD");
  const create = h.calls.find((c) => c[0] === "tab" && c[1] === "create")!;
  const envArgs = create.flatMap((x, i) => create[i - 1] === "--env" ? [x] : []);
  assertEquals(envArgs.sort(), [
    "BEADS_ACTOR=worker-1",
    "BEADS_DIR=/work/repo/.beads",
    "HOME=/h",
    "PATH=/usr/bin",
  ]);
  assert(!h.calls.flat().some((x) => x.includes("leak-me-not")));
  const start = h.calls.find((c) => c[0] === "agent")!;
  assertEquals(start.slice(start.indexOf("--") + 1), [
    "--resume",
    UUID,
    "--model",
    "sonnet",
    "--agent",
    "worker-agents:dispatch-worker",
  ]);
  assertEquals(rec.state, "resuming");
  assertEquals(rec.handle, "w1:pD9");
  assertEquals(rec.env, env); // L6 keeps the record's env, not the allowlisted additions
  assertEquals(store.rows.length, 1);
});

Deno.test("resume: refuses while the old handle is still there", async () => {
  const h = fakeHerdr({ "pane get": () => ok(fx("pane_get_agent_working.json")) });
  const a = new HerdrAdapter({ store: memStore([stopped]), run: h.run, sleep: noSleep });
  await assertRejects(() => a.resume(stopped), Error, "still working");
  assert(!h.calls.some((c) => c[1] === "create"));
});

Deno.test("resume: a session id that is not a Claude session id cannot be resumed", async () => {
  const h = fakeHerdr(creating({
    "pane get": () => fail(fx("pane_not_found.stderr.json")),
    "tab close": () => ok("{}"),
  }));
  const a = new HerdrAdapter({
    store: memStore(),
    run: h.run,
    sleep: noSleep,
    getEnv: () => undefined,
  });
  await assertRejects(() => a.resume({ ...stopped, id: "not-a-uuid" }), Error, "Claude session id");
});

Deno.test("errors never carry env values", async () => {
  const h = fakeHerdr({
    "tab create": () =>
      fail('{"error":{"code":"x","message":"bad env BEADS_ACTOR=worker-secret-1 rejected"}}'),
  });
  const a = new HerdrAdapter({ store: memStore(), run: h.run, sleep: noSleep });
  const e = await assertRejects(() =>
    a.create({ ...spec, env: { BEADS_ACTOR: "worker-secret-1" } })
  );
  assert(!(e as Error).message.includes("worker-secret-1"));
});

// --- send / stop ---------------------------------------------------------------

Deno.test("send: waits out a busy agent, then prompts once after two idle reads", async () => {
  let status = ["working", "done", "done", "done", "done"];
  const h = fakeHerdr({
    "pane get": () => ok(fx("pane_get_agent_idle.json").replace('"done"', `"${status[0]}"`)),
    "pane read": () => ok(fx("screen_agent_idle.txt")),
    "agent prompt": () => ok("{}"),
  });
  // each state() reads pane get once; advance the script on every pane get
  const run: Runner = (args) => {
    const r = h.run(args);
    if (args[0] === "pane" && args[1] === "get") {
      status = status.slice(1).length ? status.slice(1) : status;
    }
    return r;
  };
  const dirTmp = await Deno.makeTempDir({ dir: ".scratch" });
  try {
    await Deno.writeTextFile(`${dirTmp}/p.txt`, "hello agent\n");
    const a = new HerdrAdapter({ store: memStore(), run, sleep: noSleep, sendPolicy: policy });
    assertEquals(await a.send("w1:pD9", `${dirTmp}/p.txt`), "delivered");
    const prompts = h.calls.filter((c) => c[0] === "agent" && c[1] === "prompt");
    assertEquals(prompts, [["agent", "prompt", "w1:pD9", "hello agent"]]);
  } finally {
    await Deno.remove(dirTmp, { recursive: true });
  }
});

Deno.test("send: a dialog is returned and nothing is typed", async () => {
  const h = fakeHerdr({
    "pane get": () => ok(fx("pane_get_agent_idle.json")),
    "pane read": () => ok(fx("screen_agent_dialog.txt")),
  });
  const a = new HerdrAdapter({ store: memStore(), run: h.run, sleep: noSleep, sendPolicy: policy });
  assertEquals(await a.notify("w1:pD9"), "dialog");
  assert(!h.calls.some((c) => c[0] === "agent" && c[1] === "prompt"));
});

Deno.test("notify: the fixed prompt goes to a bare shell with `pane run`", async () => {
  const h = fakeHerdr({
    "pane get": () => ok(fx("pane_get_shell.json")),
    "pane process-info": () => ok(fx("process_info_shell.json")),
    "pane read": () => ok(fx("screen_shell.txt")),
    "pane run": () => ok("{}"),
  });
  const a = new HerdrAdapter({
    store: memStore([recordOf("shell")]),
    run: h.run,
    sleep: noSleep,
    sendPolicy: policy,
  });
  assertEquals(await a.notify("w1:pD9"), "delivered");
  assertEquals(h.calls.at(-1), ["pane", "run", "w1:pD9", "run baton next"]);
});

Deno.test("stop: closes the session's own tab and confirms absent", async () => {
  let closed = false;
  const h = fakeHerdr({
    "pane get": () =>
      closed ? fail(fx("pane_not_found.stderr.json")) : ok(fx("pane_get_shell.json")),
    "tab get": () => ok('{"id":"x","result":{"tab":{"pane_count":1,"tab_id":"w1:tCK"}}}'),
    "tab close": () => {
      closed = true;
      return ok("{}");
    },
  });
  const a = new HerdrAdapter({
    store: memStore([recordOf("agent")]),
    run: h.run,
    sleep: noSleep,
  });
  await a.stop("w1:pD9");
  assertEquals(h.calls.filter((c) => c[1] === "close"), [["tab", "close", "w1:tCK"]]);
  assertEquals(await a.state("w1:pD9"), "absent");
});

Deno.test("stop: a pane that shares its tab is closed alone; a stuck close throws", async () => {
  const h = fakeHerdr({
    "pane get": () => ok(fx("pane_get_shell.json")),
    "pane process-info": () => ok(fx("process_info_shell.json")),
    "pane read": () => ok(fx("screen_shell.txt")),
    "tab get": () => ok('{"id":"x","result":{"tab":{"pane_count":2,"tab_id":"w1:tCK"}}}'),
    "pane close": () => ok("{}"),
  });
  const a = new HerdrAdapter({
    store: memStore([recordOf("shell")]),
    run: h.run,
    sleep: noSleep,
  });
  await assertRejects(() => a.stop("w1:pD9"), Error, "still present");
  assertEquals(h.calls.filter((c) => c[1] === "close")[0], ["pane", "close", "w1:pD9"]);
  assert(!h.calls.some((c) => c[0] === "tab" && c[1] === "close"));
});

// --- review 2 fixes -----------------------------------------------------------------

const shellRoutes = {
  "pane get": () => ok(fx("pane_get_shell.json")),
  "pane process-info": () => ok(fx("process_info_shell.json")),
  "pane read": () => ok(fx("screen_shell.txt")),
  "pane run": () => ok("{}"),
};
const ranShell = (h: { calls: string[][] }) =>
  h.calls.some((c) => c[0] === "pane" && c[1] === "run");

Deno.test("state: an agent session whose agent exited is exited, never idle", async () => {
  assertEquals(await stateOf(shellRoutes, memStore([recordOf("agent")])), "exited");
  // a record written before `launch` existed is read as an agent session
  const old = recordOf("agent");
  delete old.launch;
  assertEquals(await stateOf(shellRoutes, memStore([old])), "exited");
  // a handle with no record at all is not fed text either
  assertEquals(await stateOf(shellRoutes, memStore()), "exited");
  // only a session created as a shell is idle at a shell prompt
  assertEquals(await stateOf(shellRoutes, memStore([recordOf("shell")])), "idle");
});

Deno.test("send / notify: an exited agent session is gone and no text reaches the shell", async () => {
  const h = fakeHerdr(shellRoutes);
  const a = new HerdrAdapter({
    store: memStore([recordOf("agent")]),
    run: h.run,
    sleep: noSleep,
    sendPolicy: policy,
  });
  assertEquals(await a.notify("w1:pD9"), "gone");
  const dir = await Deno.makeTempDir({ dir: ".scratch" });
  try {
    await Deno.writeTextFile(`${dir}/p.txt`, "rm -rf somewhere\n");
    assertEquals(await a.send("w1:pD9", `${dir}/p.txt`), "gone");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
  assert(!ranShell(h));
  assert(!h.calls.some((c) => c[0] === "agent" && c[1] === "prompt"));
});

Deno.test("stop: an unknown handle closes nothing", async () => {
  const h = fakeHerdr({
    ...shellRoutes,
    "pane close": () => ok("{}"),
    "tab close": () => ok("{}"),
  });
  const a = new HerdrAdapter({
    store: memStore([recordOf("agent", { handle: "w1:pOTHER" })]),
    run: h.run,
    sleep: noSleep,
  });
  await assertRejects(() => a.stop("w1:pD9"), Error, "not a session this adapter created");
  assertEquals(h.calls, []);
});

Deno.test("stop: a pane that moved out of the recorded tab is not closed", async () => {
  const h = fakeHerdr({
    ...shellRoutes,
    "pane close": () => ok("{}"),
    "tab close": () => ok("{}"),
  });
  const a = new HerdrAdapter({
    store: memStore([recordOf("agent", { tab_id: "w1:tELSE" })]),
    run: h.run,
    sleep: noSleep,
  });
  await assertRejects(() => a.stop("w1:pD9"), Error, "no longer in the session's tab");
  assert(!h.calls.some((c) => c[1] === "close"));
});

Deno.test("create: a prompt that failed to send is retried by the next create", async () => {
  const dir = await Deno.makeTempDir({ dir: ".scratch" });
  try {
    await Deno.writeTextFile(`${dir}/p.txt`, "do the task\n");
    let prompts = 0;
    const h = fakeHerdr(creating({
      "pane get": () => ok(fx("pane_get_agent_idle.json")),
      "pane read": () => ok(fx("screen_agent_idle.txt")),
      "agent prompt": () => {
        prompts++;
        return prompts === 1
          ? fail('{"error":{"code":"internal","message":"socket reset"}}')
          : ok("{}");
      },
    }));
    const store = memStore();
    const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep, sendPolicy: policy });
    const withPrompt = { ...spec, promptFile: `${dir}/p.txt` };
    await assertRejects(() => a.create(withPrompt), Error, "socket reset");
    assertEquals(store.rows.length, 1); // the record was written before the send
    const second = await a.create(withPrompt);
    assertEquals(second.prompt, "delivered");
    assertEquals(prompts, 2);
    assertEquals((store.rows[0] as HerdrRecord).prompt_pending, undefined);
    // delivered once: a further create does not send again
    assertEquals((await a.create(withPrompt)).prompt, "none");
    assertEquals(prompts, 2);
    assertEquals(h.calls.filter((c) => c[0] === "tab" && c[1] === "create").length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("create: when the L6 write fails the tab it made is closed", async () => {
  const h = fakeHerdr(creating({ "tab close": () => ok("{}") }));
  const store = memStore();
  store.upsert = () => Promise.reject(new Error("disk full"));
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
  await assertRejects(() => a.create(spec), Error, "disk full");
  assertEquals(h.calls.at(-1), ["tab", "close", "w1:tCK"]);
});

Deno.test("create: resume:true does not skip the liveness check", async () => {
  const h = fakeHerdr(creating({ "pane get": () => ok(fx("pane_get_agent_working.json")) }));
  const a = new HerdrAdapter({
    store: memStore([recordOf("agent")]),
    run: h.run,
    sleep: noSleep,
  });
  await assertRejects(() => a.create({ ...spec, resume: true }), Error, "still working");
  assert(!h.calls.some((c) => c[0] === "tab"));
});

Deno.test("resume: a target that is an id wins over another record's handle", async () => {
  const other = recordOf("agent", { id: "other-id", handle: UUID, cwd: "/elsewhere" });
  const h = fakeHerdr(creating({ "pane get": () => fail(fx("pane_not_found.stderr.json")) }));
  const store = memStore([other, recordOf("agent", { state: "stopped" })]);
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep, getEnv: () => undefined });
  const rec = await a.resume(UUID);
  assertEquals(rec.id, UUID);
  assertEquals(rec.cwd, "/work/repo");
  // with no id match, the handle is used
  const byHandle = await a.resume("w1:pD9");
  assertEquals(byHandle.id, UUID);
});

Deno.test("argv: a value that herdr would read as an option is refused", async () => {
  const h = fakeHerdr(creating());
  const a = new HerdrAdapter({ store: memStore(), run: h.run, sleep: noSleep });
  await assertRejects(() => a.create({ ...spec, cwd: "--evil" }), Error, "cwd must not start");
  assertEquals(h.calls, []);
  assertEquals(await a.state("--evil"), "unknown");
  assert(!h.calls.some((c) => c.includes("--evil")));
});

Deno.test("errors never carry env values, whatever their length", async () => {
  const h = fakeHerdr({
    "tab create": () => fail('{"error":{"code":"x","message":"bad env A=7 and B=ab rejected"}}'),
  });
  const a = new HerdrAdapter({ store: memStore(), run: h.run, sleep: noSleep });
  const e = await assertRejects(() => a.create({ ...spec, env: { A: "7", B: "ab" } }));
  const m = (e as Error).message;
  assert(!m.includes("=7") && !m.includes("=ab"));
  assert(m.includes("bad env"));
});

// --- create: replacement only after a positive "gone"; one create per id at a time ----

Deno.test("create: an unknown state of the existing session spawns nothing and keeps the record", async () => {
  // the check itself fails (transient), then an agent whose status herdr does not know
  for (
    const pane of [
      () => fail('{"error":{"code":"busy","message":"try later"}}'),
      () => ok(fx("pane_get_agent_working.json").replace('"working"', '"mystery"')),
    ]
  ) {
    const h = fakeHerdr(creating({ "pane get": pane }));
    const old = recordOf("agent");
    const store = memStore([old]);
    const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
    await assertRejects(() => a.create(spec), Error, "could not be determined");
    assertEquals(store.rows, [old]);
    assert(!h.calls.some((c) => c[0] === "tab" && c[1] === "create"));
  }
});

Deno.test("create: an absent or exited session is replaced", async () => {
  const h = fakeHerdr(creating({ "pane get": () => fail(fx("pane_not_found.stderr.json")) }));
  const store = memStore([recordOf("agent")]);
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
  await a.create(spec);
  assertEquals(h.calls.filter((c) => c[0] === "tab" && c[1] === "create").length, 1);
});

// --- an exited session's own pane is closed before its record is replaced ---------------

/** Old pane: an exited agent session at a shell until its tab is closed (unless `stuck`). */
function exitedRoutes(stuck: boolean, closeFails = false) {
  let closed = false;
  return creating({
    "pane get": () =>
      closed ? fail(fx("pane_not_found.stderr.json")) : ok(fx("pane_get_shell.json")),
    "tab get": () => ok('{"id":"x","result":{"tab":{"pane_count":1,"tab_id":"w1:tCK"}}}'),
    "tab close": () => {
      if (closeFails) return fail('{"error":{"code":"busy","message":"cannot close"}}');
      closed = !stuck;
      return ok("{}");
    },
  });
}
const closes = (h: { calls: string[][] }) => h.calls.filter((c) => c[1] === "close");
const pushedOut = (h: { calls: string[][] }) => tabCreates(h) === 0;

Deno.test("create: an exited session's old pane is closed once, then the new session is recorded", async () => {
  const h = fakeHerdr(exitedRoutes(false));
  const store = memStore([recordOf("agent", { handle: "w1:pD9" })]);
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
  await a.create(spec);
  assertEquals(closes(h), [["tab", "close", "w1:tCK"]]);
  assertEquals(tabCreates(h), 1);
  assert(h.calls.findIndex((c) => c[1] === "close") < h.calls.findIndex((c) => c[1] === "create"));
  assertEquals(store.rows.length, 1);
  assertEquals(store.rows[0].state, "starting");
});

Deno.test("create: when the old pane does not close, it throws, keeps the record and spawns nothing", async () => {
  for (const routes of [exitedRoutes(true), exitedRoutes(false, true)]) {
    const h = fakeHerdr(routes);
    const old = recordOf("agent");
    const store = memStore([old]);
    const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
    await assertRejects(() => a.create(spec), Error);
    assertEquals(store.rows, [old]);
    assert(pushedOut(h));
    assert(closes(h).every((c) => c[2] === "w1:tCK"));
  }
});

Deno.test("resume: an exited session's old pane is closed once, then the new session is recorded", async () => {
  const h = fakeHerdr(exitedRoutes(false));
  const store = memStore([{ ...stopped, handle: "w1:pD9", tab_id: "w1:tCK" } as SessionRecord]);
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep, getEnv: () => undefined });
  const rec = await a.resume(UUID);
  assertEquals(closes(h), [["tab", "close", "w1:tCK"]]);
  assertEquals(tabCreates(h), 1);
  assertEquals(rec.state, "resuming");
  assertEquals(store.rows.length, 1);
});

Deno.test("resume: when the old pane does not close, it throws, keeps the record and spawns nothing", async () => {
  for (const routes of [exitedRoutes(true), exitedRoutes(false, true)]) {
    const h = fakeHerdr(routes);
    const old = { ...stopped, handle: "w1:pD9", tab_id: "w1:tCK" } as SessionRecord;
    const store = memStore([old]);
    const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep, getEnv: () => undefined });
    await assertRejects(() => a.resume(UUID), Error);
    assertEquals(store.rows, [old]);
    assert(pushedOut(h));
  }
});

const tabCreates = (h: { calls: string[][] }) =>
  h.calls.filter((c) => c[0] === "tab" && c[1] === "create").length;
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const lockRoot = () => `.scratch/test-locks/${crypto.randomUUID()}`;

Deno.test("create: two concurrent creates of one id (two adapters, one lock dir and L6) make one tab", async () => {
  const h = fakeHerdr(creating({ "pane get": () => ok(fx("pane_get_agent_working.json")) }));
  const store = memStore();
  const lockDir = lockRoot();
  const mk = () =>
    new BaseAdapter({
      store,
      run: h.run,
      sleep: realSleep,
      lockDir,
      isAlive: () => true,
      lockPollMs: 1,
      lockPolls: 2000,
    });
  const [x, y] = await Promise.all([mk().create(spec), mk().create(spec)]);
  assertEquals(tabCreates(h), 1);
  assertEquals(x.record.handle, y.record.handle);
  assertEquals(store.rows.length, 1);
  // released: the lock directory holds no lock any more
  assertEquals([...Deno.readDirSync(lockDir)], []);
});

Deno.test("create: the lock is released when create fails", async () => {
  const h = fakeHerdr({ "tab create": () => fail('{"error":{"code":"x","message":"no"}}') });
  const lockDir = lockRoot();
  const a = new BaseAdapter({ store: memStore(), run: h.run, sleep: noSleep, lockDir });
  await assertRejects(() => a.create(spec));
  assertEquals([...Deno.readDirSync(lockDir)], []);
});

Deno.test("create: a lock held by a live owner times out with a clear error, spawning nothing", async () => {
  const h = fakeHerdr(creating());
  const lockDir = lockRoot();
  Deno.mkdirSync(`${lockDir}/${encodeURIComponent(UUID)}.lock`, { recursive: true });
  Deno.writeTextFileSync(
    `${lockDir}/${encodeURIComponent(UUID)}.lock/owner`,
    JSON.stringify({ pid: 4242, token: "t" }),
  );
  const a = new BaseAdapter({
    store: memStore(),
    run: h.run,
    sleep: noSleep,
    lockDir,
    isAlive: () => true,
    lockPolls: 3,
  });
  await assertRejects(() => a.create(spec), Error, "could not take the lock");
  assertEquals(h.calls, []);
});

Deno.test("create: a lock whose owner is dead, or never wrote its owner, is taken over (injected clock)", async () => {
  for (const owner of [JSON.stringify({ pid: 4242, token: "t" }), null]) {
    const h = fakeHerdr(creating());
    const lockDir = lockRoot();
    const dir = `${lockDir}/${encodeURIComponent(UUID)}.lock`;
    Deno.mkdirSync(dir, { recursive: true });
    if (owner) Deno.writeTextFileSync(`${dir}/owner`, owner);
    let t = 0;
    const a = new BaseAdapter({
      store: memStore(),
      run: h.run,
      sleep: () => {
        t += 10_000; // each poll advances the fake clock
        return Promise.resolve();
      },
      lockDir,
      isAlive: (pid) => pid !== 4242,
      now: () => t,
      ownerGraceMs: 5000,
      lockPolls: 5,
    });
    await a.create(spec);
    assertEquals(tabCreates(h), 1);
  }
});

Deno.test("resume: the same stale record resumed twice at once starts exactly one session", async () => {
  const h = fakeHerdr(creating({
    "pane get w1:pOLD": () => fail(fx("pane_not_found.stderr.json")),
    "pane get w1:pD9": () => ok(fx("pane_get_agent_working.json")),
  }));
  const store = memStore([stopped]);
  const lockDir = lockRoot();
  const mk = () =>
    new BaseAdapter({
      store,
      run: h.run,
      sleep: realSleep,
      lockDir,
      isAlive: () => true,
      lockPollMs: 1,
      lockPolls: 2000,
      getEnv: () => undefined,
    });
  const results = await Promise.allSettled([mk().resume(stopped), mk().resume(stopped)]);
  assertEquals(tabCreates(h), 1);
  assertEquals(results.filter((r) => r.status === "fulfilled").length, 1);
  const bad = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert(String(bad.reason).includes("still"));
  assertEquals(store.rows.length, 1);
  assertEquals(store.rows[0].handle, "w1:pD9");
  assertEquals([...Deno.readDirSync(lockDir)], []);
});

Deno.test("resume: a stale record object is replaced by the current L6 record", async () => {
  const h = fakeHerdr(creating({
    "pane get w1:pOLD": () => fail(fx("pane_not_found.stderr.json")),
    "pane get w1:pNEW": () => ok(fx("pane_get_agent_working.json")),
  }));
  // L6 already holds a live replacement; the caller still has the old, stopped copy.
  const store = memStore([{ ...stopped, handle: "w1:pNEW", state: "working" }]);
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep, getEnv: () => undefined });
  await assertRejects(() => a.resume(stopped), Error, "still working");
  assertEquals(tabCreates(h), 0);
});

// --- workspace -----------------------------------------------------------------

const wsList = (rows: { id: string; label: string }[]) =>
  ok(JSON.stringify({
    id: "x",
    result: {
      type: "workspace_list",
      workspaces: rows.map((r) => ({ workspace_id: r.id, label: r.label })),
    },
  }));

Deno.test("create with a workspace: the label is resolved and the tab is created there", async () => {
  // the fixture's tab_create reply says workspace w1, so "baton" must resolve to w1
  const h = fakeHerdr(creating({
    "workspace list": () => wsList([{ id: "wF", label: "root" }, { id: "w1", label: "baton" }]),
  }));
  const store = memStore();
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
  const { record } = await a.create({ ...spec, workspace: "baton" });
  assertEquals(h.calls[0], ["workspace", "list"]);
  assertEquals(h.calls[1].slice(0, 4), ["tab", "create", "--workspace", "w1"]);
  assertEquals((record as HerdrRecord).workspace, "baton");
});

Deno.test("create without a workspace passes no --workspace and asks for no list", async () => {
  const h = fakeHerdr(creating());
  await new HerdrAdapter({ store: memStore(), run: h.run, sleep: noSleep }).create(spec);
  assert(!h.calls.some((c) => c.includes("--workspace") || c[0] === "workspace"));
});

Deno.test("create with a workspace nobody (or two) carries the label spawns nothing", async () => {
  for (
    const rows of [[{ id: "wF", label: "root" }], [{ id: "wA", label: "baton" }, {
      id: "wB",
      label: "baton",
    }]]
  ) {
    const h = fakeHerdr(creating({ "workspace list": () => wsList(rows) }));
    const store = memStore();
    const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
    await assertRejects(() => a.create({ ...spec, workspace: "baton" }), Error, "need exactly 1");
    assertEquals(tabCreates(h), 0);
    assertEquals(store.rows, []);
  }
});

Deno.test("create with a workspace: a tab that landed elsewhere is closed, no agent starts", async () => {
  // the label resolves to wN, but herdr's reply (the fixture) puts the tab in w1
  const h = fakeHerdr(creating({
    "workspace list": () => wsList([{ id: "wN", label: "baton" }]),
    "tab close": () => ok("{}"),
  }));
  const store = memStore();
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep });
  await assertRejects(() => a.create({ ...spec, workspace: "baton" }), Error, "not in");
  assertEquals(h.calls.at(-1), ["tab", "close", "w1:tCK"]);
  assert(!h.calls.some((c) => c[0] === "agent"));
  assertEquals(store.rows, []);
});

Deno.test("resume starts in the workspace the record was created in", async () => {
  const h = fakeHerdr(creating({
    "pane get": () => fail(fx("pane_not_found.stderr.json")),
    "workspace list": () => wsList([{ id: "w1", label: "baton" }]),
  }));
  const store = memStore([{ ...stopped, workspace: "baton" } as SessionRecord]);
  const a = new HerdrAdapter({ store, run: h.run, sleep: noSleep, getEnv: () => undefined });
  await a.resume(stopped.id);
  const create = h.calls.find((c) => c[0] === "tab" && c[1] === "create")!;
  assertEquals(create.slice(2, 4), ["--workspace", "w1"]);
});
