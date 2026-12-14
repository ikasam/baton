// Shared setup of the day-machine tests (child 7, PR A): the orchestrator `o1`, fake workers with
// an adapter state each, the CLI harness of the dispatch / scene tests and helpers that run the
// printed `baton day ...` lines the way the agent would. Nothing here touches a real session.

import { assert, assertEquals } from "./deps.ts";
import { ActionLog } from "../src/log/actions.ts";
import { acquireDirLock } from "../src/log/lock.ts";
import { readDay } from "../src/day/state.ts";
import type { DayDeps } from "../src/day/steps.ts";
import type { RuntimeState } from "../src/runtime/port.ts";
import { lastJson, type Printed } from "./dispatch_support.ts";
import { addTurn } from "./gate_flow_support.ts";
import { setup, tickOnce } from "./scene_support.ts";
import type { S } from "./scene_support.ts";

export { tickOnce };
export type { S };

export async function daySetup() {
  const s = await setup();
  // S4's listing is injected (the real one runs `bd`): tests change `timed` between steps
  // the audit runner is faked by the harness; the claude dir is only resolved, never read
  s.h.ctx.env = (n) =>
    n === "CLAUDE_CONFIG_DIR"
      ? `${s.stateDir}/claude`
      : n === "BD_HUMAN"
      ? "test-human"
      : undefined;
  const timed = { wakeDue: [] as string[], overdue: [] as string[], fail: false, calls: 0 };
  s.h.ctx.makeTimedReader = () => (now: Date) => {
    timed.calls++;
    if (timed.fail) return Promise.reject(new Error("bd list failed (injected)"));
    return Promise.resolve({ wakeDue: timed.wakeDue, overdue: timed.overdue, now } as {
      wakeDue: string[];
      overdue: string[];
    });
  };
  const addWorker = async (
    id: string,
    state: RuntimeState,
    l6: "working" | "waiting" | "stopped" | "retiring" | "retired" = "working",
  ) => {
    await s.registry.upsert({
      id,
      runtime: "fake",
      handle: `h-${id}`,
      cwd: "/work/project",
      env: {},
      model: "sonnet",
      agent_definition: "worker",
      role: "worker",
      state: l6,
    });
    s.runtime.states.set(`h-${id}`, state);
  };
  const workerNext = async (id: string) => {
    const r = await s.h.cli("next", "--as", "worker", "--session", id);
    assertEquals(r.code, 0, r.errs.join("\n"));
    return { head: r.lines[0], p: lastJson(r.lines), lines: r.lines };
  };
  const day = () => readDay(s.stateDir);
  const dayCli = (step: string, ...rest: string[]) => s.h.cli("day", step, ...rest);
  /** Runs the printed line of an action (a RUN's first command). */
  const runLine = (p: Printed) => s.h.exec(p.commands[0]);
  /** The orchestrator's next must be `RUN day:<step>`; the printed line is run; it must succeed. */
  const runStepNext = async (step: string) => {
    const r = await s.next();
    assert(r.head.startsWith(`ACTION RUN day:${step}`), `${step}: ${r.head}`);
    const out = await runLine(r.p);
    assertEquals(out.code, 0, `${step}: ${out.errs.join("\n")}`);
    return { r, out };
  };
  /** One human turn, classified with `token` by the orchestrator. */
  const receive = async (token: string, key: string, minute: number) => {
    await addTurn(s.stateDir, key, "o1", minute, `hash-${key}`);
    const r = await s.next();
    assert(r.head.startsWith(`ACTION RECEIVE ${key}`), r.head);
    const d = await s.done(r.p.id, token);
    assertEquals(d.code, 0, d.errs.join("\n"));
    return d;
  };
  const lifecycle = async () => {
    try {
      return JSON.parse(await Deno.readTextFile(`${s.stateDir}/lifecycle.json`));
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return null;
      throw e;
    }
  };
  const readJson = async (name: string) => {
    try {
      return JSON.parse(await Deno.readTextFile(`${s.stateDir}/${name}`));
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return null;
      throw e;
    }
  };
  const execs = async (prefix: string) =>
    (await s.events()).filter((e) => e.type === "exec" && e.command.startsWith(prefix));
  const sessionState = async (id: string) => (await s.registry.get(id))?.state;
  /** A DayDeps over this state dir, with the real gate lock, for direct calls of the steps. */
  const deps = (over: Partial<DayDeps> = {}): DayDeps => ({
    stateDir: s.stateDir,
    log: new ActionLog(`${s.stateDir}/actions.jsonl`, s.h.ctx.clock),
    clock: s.h.ctx.clock,
    newId: () => `d-${crypto.randomUUID()}`,
    registry: s.registry,
    runtime: s.runtime,
    lock: () =>
      acquireDirLock({
        dir: `${s.stateDir}/locks/gate.lock`,
        what: "the gate lock",
        pollMs: 2,
        polls: 2000,
      }),
    ...over,
  });
  /** A fixed clock the test moves by hand. */
  const clock = { now: new Date(Date.UTC(2026, 11, 2, 10, 0, 0)), n: 0 };
  const useClock = () => {
    s.h.ctx.clock = () => new Date(clock.now.getTime() + 1000 * clock.n++);
  };
  return {
    ...s,
    addWorker,
    tick: () => tickOnce(s),
    workerNext,
    day,
    dayCli,
    runLine,
    runStepNext,
    receive,
    lifecycle,
    readJson,
    execs,
    sessionState,
    deps,
    clock,
    useClock,
    timed,
  };
}
export type D = Awaited<ReturnType<typeof daySetup>>;
