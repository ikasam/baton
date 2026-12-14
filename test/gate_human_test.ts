// bt-rcq.44: a gate is assigned to a real human, never to the placeholder `user`.
//   the human is the first `userActors` of dispatch-policy.json, else BD_HUMAN, else USER; with
//   none of them, `done` of the ASK refuses and creates nothing (the action stays open).
// Real scratch beads database (skipped without bd / BATON_TEST_BEADS_ROOT, like gate_e2e_test.ts);
// the refusal and the name handed to the injected store are also checked without bd.

import { assert, assertEquals } from "./deps.ts";
import { ActionLog } from "../src/log/actions.ts";
import { GateStore } from "../src/gate/store.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { bd, scratchDb, scratchSkipReason, tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";
import { addTurn, FakeGates } from "./gate_flow_support.ts";
import { sampleTemplate } from "./gate_support.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`gate human test (real bd part) skipped: ${skip}`);

const ASK_FILE = JSON.stringify({
  decide: "How to treat the user's last message",
  why: "No result token fits and no rule decides it",
  effects: ["Treat it as a new feature request", "Treat it as a question to answer"],
  recommend: { option: "A", reason: "it names a deliverable" },
});

type Env = Record<string, string>;

async function askAndDone(
  h: ReturnType<typeof harness>,
  stateDir: string,
): Promise<{ code: number; errs: string[]; askId: string }> {
  await addTurn(stateDir, "t1", "o1", 0, "h1");
  const r1 = await h.cli("next", "--as", "orchestrator", "--session", "o1");
  assertEquals(r1.code, 0, r1.errs.join("\n"));
  assert(r1.lines[0].startsWith("ACTION RECEIVE t1"), r1.lines[0]);
  assertEquals((await h.cli("done", lastJson(r1.lines).id, "--result", "other")).code, 0);
  const r2 = await h.cli("next", "--as", "orchestrator", "--session", "o1");
  const ask = lastJson(r2.lines);
  assertEquals(ask.kind, "ASK");
  const p = `${stateDir}/ask.json`;
  await Deno.writeTextFile(p, ASK_FILE);
  const d = await h.cli("done", ask.id, "--result", "filled", "--file", p);
  return { code: d.code, errs: d.errs, askId: ask.id };
}

async function realSetup(env: Env, policy?: unknown, human?: string) {
  const db = await scratchDb();
  assert(typeof db !== "string");
  const stateDir = await tempDir();
  if (policy !== undefined) {
    await Deno.writeTextFile(`${stateDir}/dispatch-policy.json`, JSON.stringify(policy));
  }
  const registry = new SessionRegistry(`${stateDir}/sessions.json`);
  const h = harness({
    stateDir,
    beadsDir: db.beadsDir,
    makeStore: (o) => new BeadsStore(o),
    runtime: new FakeRuntime(registry),
  });
  h.ctx.env = (n) => env[n];
  const probe = new GateStore({ beadsDir: db.beadsDir, session: "probe", userName: human });
  return { db, stateDir, h, probe };
}

for (
  const c of <{ name: string; env: Env; policy: unknown; want: string }[]> [
    {
      name: "BD_HUMAN",
      env: { BD_HUMAN: "human-a", USER: "login-b" },
      policy: undefined,
      want: "human-a",
    },
    {
      name: "USER when BD_HUMAN is absent",
      env: { USER: "login-b" },
      policy: undefined,
      want: "login-b",
    },
    {
      name: "userActors of the policy before BD_HUMAN",
      env: { BD_HUMAN: "human-a" },
      policy: { userActors: ["policy-c", "other"] },
      want: "policy-c",
    },
  ]
) {
  Deno.test({
    name: `gate human (real bd): the gate is assigned to ${c.name}, and it reads valid`,
    ignore: !!skip,
    fn: async () => {
      const { db, stateDir, h, probe } = await realSetup(c.env, c.policy, c.want);
      const d = await askAndDone(h, stateDir);
      assertEquals(d.code, 0, d.errs.join("\n"));
      const gates = await probe.list();
      assertEquals(gates.length, 1);
      // read by a store that knows the human: a valid gate
      assertEquals([gates[0].valid, gates[0].problems], [true, []]);
      assertEquals(JSON.parse(await bd(db, "show", gates[0].id))[0].assignee, c.want);
    },
  });
}

Deno.test({
  name:
    "gate human (real bd): no human known -> the ASK done refuses, no gate, the action stays open",
  ignore: !!skip,
  fn: async () => {
    const { stateDir, h, probe } = await realSetup({}, undefined, "human-a");
    const d = await askAndDone(h, stateDir);
    assertEquals(d.code, 1);
    assert(d.errs.join("\n").includes("no human actor"), d.errs.join("\n"));
    assertEquals((await probe.list()).length, 0);
    const log = new ActionLog(`${stateDir}/actions.jsonl`, h.ctx.clock);
    const ask = (await log.events()).find((e) => e.type === "issued" && e.id === d.askId);
    assert(ask);
    assert(!(await log.events()).some((e) => e.type === "done" && e.id === d.askId));
    // the human appears: the same ASK can now be done
    h.ctx.env = (n) => ({ BD_HUMAN: "human-a" })[n];
    const p = `${stateDir}/ask.json`;
    const again = await h.cli("done", d.askId, "--result", "filled", "--file", p);
    assertEquals(again.code, 0, again.errs.join("\n"));
    assertEquals((await probe.list()).length, 1);
  },
});

Deno.test("gate human: the injected store gets the resolved name (policy, BD_HUMAN, USER, none)", async () => {
  for (
    const [env, policy, want] of [
      [{ BD_HUMAN: "h1", USER: "u1" }, undefined, "h1"],
      [{ USER: "u1" }, undefined, "u1"],
      [{ BD_HUMAN: "h1" }, { userActors: ["p1"] }, "p1"],
      [{ BD_HUMAN: "  " }, undefined, undefined],
    ] as [Env, unknown, string | undefined][]
  ) {
    const stateDir = await tempDir();
    if (policy !== undefined) {
      await Deno.writeTextFile(`${stateDir}/dispatch-policy.json`, JSON.stringify(policy));
    }
    const gates = new FakeGates();
    const names: (string | undefined)[] = [];
    const registry = new SessionRegistry(`${stateDir}/sessions.json`);
    const fake = new FakeStore();
    const h = harness({
      stateDir,
      beadsDir: "/beads",
      makeStore: (o) => fake.forSession(o.session),
      runtime: new FakeRuntime(registry),
    });
    h.ctx.env = (n) => env[n];
    h.ctx.makeGateStore = (o) => {
      names.push(o.userName);
      return gates;
    };
    const d = await askAndDone(h, stateDir);
    assertEquals(d.code, 0, d.errs.join("\n"));
    assertEquals(names, [want]);
  }
});

Deno.test({
  name:
    "gate human (real bd): a gate made before bt-rcq.44 (held by `user`) still reads valid and can be answered",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    const legacy = new GateStore({ beadsDir: db.beadsDir, session: "probe" });
    const g = await legacy.open({ action: "a-1", template: await sampleTemplate() });
    assert(g.ok);
    const human = new GateStore({ beadsDir: db.beadsDir, session: "probe", userName: "human-a" });
    const v = await human.get(g.view.id);
    assertEquals([v?.valid, v?.problems], [true, []]);
    const a = await human.answer(g.view.id, "A", "human-a");
    assert(a.ok, JSON.stringify(a));
  },
});
