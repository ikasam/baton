// Shared setup of the ladder / scene flow tests: the CLI harness over a fake task store, a fake gate
// store, a counting Jev port and helpers to record scenes and read the events back.

import { assert, assertEquals } from "./deps.ts";
import type { JevAnswer, JevPort } from "../src/classify/jev.ts";
import { ActionLog, type LogEvent } from "../src/log/actions.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { recordScene, type SceneInput } from "../src/request/scene.ts";
import { RuleStore } from "../src/rules/store.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";
import { addTurn, FakeGates } from "./gate_flow_support.ts";
import { tempDir } from "./scratch_db.ts";

export class FakeJev implements JevPort {
  calls: { kind: string; facts: Record<string, string> }[] = [];
  answer: JevAnswer = { score: 0.5 };
  classify(req: { kind: string; facts: Record<string, string> }): Promise<JevAnswer> {
    this.calls.push(req);
    return Promise.resolve(this.answer);
  }
}

export const REVIEW_SHIP = JSON.stringify({
  condition: "a scene with the same fields",
  scope: "the ladder's judge step",
  exceptions: "none",
  outcome: "ship",
  reason: "the judgment was right",
});

export const gateFile = (options: string[], recommend: string) =>
  JSON.stringify({
    decide: "How the scene is settled",
    why: "No rule decides it and the ladder may not",
    effects: options.map((o) => `What option ${o} does`),
    recommend: { option: recommend, reason: "it is the safe one" },
  });

/** A fixed early time for rules the tests write by hand (before the harness clock). */
export const EARLY = () => new Date(Date.UTC(2026, 11, 2, 9, 0, 0));

export async function setup(gates: FakeGates = new FakeGates()) {
  const stateDir = await tempDir();
  const registry = new SessionRegistry(`${stateDir}/sessions.json`);
  const runtime = new FakeRuntime(registry);
  const fake = new FakeStore();
  const taskReads: string[] = [];
  const h = harness({
    stateDir,
    beadsDir: "/beads",
    makeStore: (o) => {
      const st = fake.forSession(o.session);
      return {
        ...st,
        getTask: (id) => {
          taskReads.push(id);
          return st.getTask(id);
        },
      };
    },
    runtime,
  });
  const jev = new FakeJev();
  h.ctx.makeJevPort = () => jev;
  h.ctx.makeGateStore = () => gates;
  h.ctx.gateLock = { pollMs: 2, polls: 2000 };
  const log = new ActionLog(`${stateDir}/actions.jsonl`, () => new Date(Date.UTC(2026, 11, 3)));
  const next = async () => {
    const r = await h.cli("next", "--as", "orchestrator", "--session", "o1");
    assertEquals(r.code, 0, r.errs.join("\n"));
    return { head: r.lines[0], p: lastJson(r.lines), lines: r.lines, errs: r.errs };
  };
  const done = (id: string, result: string, ...rest: string[]) =>
    h.cli("done", id, "--result", result, ...rest);
  const file = async (name: string, text: string) => {
    const p = `${stateDir}/${name}`;
    await Deno.writeTextFile(p, text);
    return p;
  };
  const events = (): Promise<LogEvent[]> => log.events();
  const ofType = async <T extends LogEvent["type"]>(t: T) =>
    (await events()).filter((e): e is Extract<LogEvent, { type: T }> => e.type === t);
  const scene = (
    id: string,
    kind: string,
    fields: SceneInput["scene"],
    answers: string[],
    extra: Partial<SceneInput> = {},
  ) =>
    recordScene(log, {
      id,
      session: "o1",
      kind,
      scene: fields,
      facts: { note: `facts of ${id}` },
      answers,
      ...extra,
    });
  const writeJev = (kinds: Record<string, { lower: number; upper: number }>) =>
    Deno.writeTextFile(
      `${stateDir}/jev.json`,
      JSON.stringify({ enabled: true, profile: "personal", kinds }),
    );
  return {
    stateDir,
    registry,
    runtime,
    fake,
    gates,
    h,
    jev,
    log,
    next,
    done,
    file,
    events,
    ofType,
    scene,
    writeJev,
    taskReads,
    rules: new RuleStore(`${stateDir}/rules.json`, { now: EARLY }),
    cleanup: () => Deno.remove(stateDir, { recursive: true }),
  };
}
export type S = Awaited<ReturnType<typeof setup>>;

/** next -> a judge for `scene`; returns its id. */
export async function expectJudge(s: S, scene: string) {
  const r = await s.next();
  assertEquals([r.p.kind, r.p.task, r.p.detail], ["WORK", scene, "judge"], r.lines.join("\n"));
  return r;
}

/** A human turn the agent classifies `other` (the RECEIVE then its done). */
export async function otherTurn(s: S, key: string, minute: number, hash: string) {
  await addTurn(s.stateDir, key, "o1", minute, hash);
  const r = await s.next();
  assert(r.head.startsWith(`ACTION RECEIVE ${key}`), r.head);
  const d = await s.done(r.p.id, "other");
  assertEquals(d.code, 0, d.errs.join("\n"));
}

export async function idleOrchestrator(s: S) {
  await s.registry.upsert({
    id: "o1",
    runtime: "fake",
    handle: "h-o1",
    cwd: "/work/project",
    env: {},
    model: "opus",
    agent_definition: "orchestrator",
    role: "orchestrator",
    state: "working",
  });
  s.runtime.states.set("h-o1", "idle");
}

export const tickOnce = async (s: S) => {
  const t = await s.h.cli("tick", "--claude-dir", `${s.stateDir}/claude`);
  assertEquals(t.code, 0, t.errs.join("\n"));
};
