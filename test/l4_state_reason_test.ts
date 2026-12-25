// bt-2sh.6 (L4): `tick` reads the caller's own pane when its record has no handle, and a failed
// state read keeps why it failed.
import { assert, assertEquals } from "./deps.ts";
import { ActionLog, type LogEvent } from "../src/log/actions.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { HerdrAdapter } from "../src/runtime/herdr/adapter.ts";
import type { RunResult } from "../src/runtime/herdr/run.ts";
import { readSessionState } from "../src/tick/tick.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness } from "./dispatch_support.ts";

const clock = () => new Date(0);
const noStore = {
  get: () => Promise.resolve(null),
  list: () => Promise.resolve([]),
  upsert: () => Promise.resolve(),
};

const readWith = (run: (args: readonly string[]) => Promise<RunResult>) =>
  readSessionState(
    { state: "working", handle: "w1:p1" },
    new HerdrAdapter({ store: noStore, run }),
    clock,
  );

const reply = (stdout: string): Promise<RunResult> =>
  Promise.resolve({ code: 0, stdout, stderr: "" });

Deno.test("L4: a herdr that cannot be started leaves the error in the reason", async () => {
  const r = await readWith(() => Promise.reject(new Deno.errors.NotCapable("no run access")));
  assertEquals(r.state, "unknown");
  assertEquals(
    r.reason,
    "the adapter could not read the pane state: herdr pane get failed: NotCapable",
  );
});

Deno.test("L4: a herdr error message is kept without home directory paths", async () => {
  const stderr = JSON.stringify({
    error: { code: "no_server", message: "cannot connect /Users/<user>/.config/herdr.sock" },
  });
  const r = await readWith(() => Promise.resolve({ code: 1, stdout: "", stderr }));
  assertEquals(
    r.reason,
    "the adapter could not read the pane state: " +
      "herdr pane get failed (no_server): cannot connect <path>",
  );
});

Deno.test("L4: an unrecognized agent status is named in the reason", async () => {
  const pane = { pane_id: "w1:p1", tab_id: "w1:t1", agent: "claude", agent_status: "paused" };
  const r = await readWith(() => reply(JSON.stringify({ result: { pane } })));
  assertEquals(
    r.reason,
    'the adapter could not read the pane state: unrecognized agent_status "paused"',
  );
});

Deno.test("L4: tick reads the caller's own orchestrator pane; other records stay not_read", async () => {
  const stateDir = await tempDir();
  try {
    const registry = new SessionRegistry(`${stateDir}/sessions.json`);
    const runtime = new FakeRuntime(registry);
    const store = new FakeStore();
    const h = harness({
      stateDir,
      beadsDir: "/beads-fake",
      makeStore: (o) => store.forSession(o.session),
      runtime,
    });
    const self = (id: string, claude: string) =>
      registry.upsert({
        id,
        runtime: "self",
        handle: "",
        cwd: "/w",
        env: { CLAUDE_SESSION_ID: claude },
        model: "",
        agent_definition: "orchestrator",
        role: "orchestrator",
        state: "working",
      });
    await self("mine", "claude-mine");
    await self("other", "claude-other");
    runtime.states.set("p-mine", "working");
    const env0 = h.ctx.env;
    h.ctx.env = (n) =>
      n === "HERDR_PANE_ID" ? "p-mine" : n === "CLAUDE_CODE_SESSION_ID" ? "claude-mine" : env0(n);
    const r = await h.cli("tick", "--claude-dir", stateDir);
    assertEquals(r.code, 0, r.errs.join("\n"));
    const log = new ActionLog(`${stateDir}/actions.jsonl`, clock);
    const rows = (await log.events())
      .filter((e): e is Extract<LogEvent, { type: "runtime" }> => e.type === "runtime")
      .map((e) => [e.session, e.state, e.reason ?? ""]);
    assertEquals(rows, [["mine", "working", ""], ["other", "not_read", "no adapter handle"]]);
    // read only: the pane is not stored as a handle
    assert((await registry.get("mine"))?.handle === "");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});
