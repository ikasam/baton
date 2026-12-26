// `tick` and a worker's `next` run at the same time (bt-2sh.16): each read the log before the
// other wrote, so both saw the same open stall (or none).

import { assertEquals } from "./deps.ts";
import { ActionLog, type LogEvent, type StallEvent } from "../src/log/actions.ts";
import { r6StallToProgress } from "../src/report/metrics.ts";
import { closeStalls, openStallIfNeeded, type StallDeps } from "../src/tick/stall.ts";
import { tempDir } from "./scratch_db.ts";

const T0 = Date.UTC(2030, 0, 1);
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();
const clock = () => new Date(T0 + 10 * 60_000);

async function withLog(fn: (log: ActionLog, path: string) => Promise<void>): Promise<void> {
  const dir = await tempDir();
  try {
    const path = `${dir}/actions.jsonl`;
    await fn(new ActionLog(path, clock), path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const stallsOf = async (log: ActionLog) =>
  (await log.events()).filter((e): e is StallEvent => e.type === "stall");

/** Two runs over one log file, each with its own events snapshot taken before either writes. */
async function race(
  path: string,
  act: (deps: StallDeps, events: LogEvent[]) => Promise<unknown>,
): Promise<void> {
  const runs = await Promise.all([0, 1].map(async () => {
    const log = new ActionLog(path, clock);
    return {
      deps: { log, activityAfter: () => Promise.resolve(iso(5)) },
      events: await log.events(),
    };
  }));
  await Promise.all(runs.map((r) => act(r.deps, r.events)));
}

Deno.test("stall race: two runs close one stall with a single close line", async () => {
  // `started`: an action resolved it; otherwise the CAN action went away
  for (const started of [true, false]) {
    await withLog(async (log, path) => {
      if (started) {
        await log.issue({
          id: "a-1",
          role: "worker",
          session: "w1",
          kind: "WORK",
          commands: [],
          accepts: ["done"],
          input: {},
        });
      }
      await log.stall({ session: "w1", phase: "open", since: iso(0) });
      const closed: string[] = [];
      await race(path, async (deps, events) => {
        const mine = [...(await deps.log.actions()).values()];
        await closeStalls(
          deps,
          "w1",
          { at: iso(10), events, mine, closed },
          !!started,
          undefined,
        );
      });
      assertEquals((await stallsOf(log)).map((s) => s.phase), ["open", "close"], `${started}`);
      assertEquals(closed, ["w1"]);
    });
  }
});

Deno.test("stall race: two runs open one stall with a single open line", async () => {
  await withLog(async (log, path) => {
    const opened: string[] = [];
    await race(
      path,
      (deps, events) =>
        openStallIfNeeded(
          deps,
          "w1",
          { at: iso(10), events, mine: [], opened },
          true,
          false,
          undefined,
        ),
    );
    assertEquals((await stallsOf(log)).map((s) => s.phase), ["open"]);
    assertEquals(opened, ["w1"]);
  });
});

Deno.test("stall race: a stale open never reaches back over a start recorded meanwhile", async () => {
  await withLog(async (log) => {
    await log.stall({ session: "w1", phase: "open", since: iso(0) });
    await log.stall({
      session: "w1",
      phase: "close",
      since: iso(0),
      action: "a-1",
      started_at: iso(5),
      resolved: "started",
    });
    assertEquals(await log.stall({ session: "w1", phase: "open", since: iso(0) }), false);
    assertEquals(await log.stall({ session: "w1", phase: "open", since: iso(5) }), true);
  });
});

const open = (session: string, min: number): LogEvent => ({
  type: "stall",
  session,
  phase: "open",
  since: iso(min),
  at: iso(min),
});
const close = (session: string, since: number, started: number): LogEvent => ({
  type: "stall",
  session,
  phase: "close",
  since: iso(since),
  action: "a-1",
  started_at: iso(started),
  resolved: "started",
  at: iso(started),
});

const r6 = (events: LogEvent[]) => r6StallToProgress(events, { now: iso(5000), ticksObserved: 3 });

Deno.test("R6: a close recorded twice counts once, other stalls still count", () => {
  const once = [open("w1", 0), close("w1", 0, 1)];
  const twice = [...once, close("w1", 0, 1)];
  assertEquals(r6(twice), r6(once));
  // another session with the same since, another since, and the same since opened again
  const others = [
    open("w2", 0),
    close("w2", 0, 1),
    open("w1", 2),
    close("w1", 2, 3),
    open("w1", 2),
    close("w1", 2, 4),
  ];
  assertEquals(r6([...twice, ...others]).n, 4);
});
