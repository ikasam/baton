// The facts of the operations that need no worker (`start`, `begin_return`, the rollover, `s1`...):
// day.json plus the REAL lifecycle record and the REAL trigger / collector switches, projected like
// every other step (src/day/projection.ts). Reads files; a file that cannot be read throws, and the
// caller treats that as a transient failure (nothing is written).

import type { Flag } from "../core/lifecycle.ts";
import { readLifecycleFile } from "../log/lifecycle.ts";
import type { DayFacts } from "./projection.ts";
import type { DayState } from "./state.ts";
import { readSwitch } from "./trigger.ts";

export async function basicFacts(
  stateDir: string,
  day: DayState,
  over: { flag?: Flag } = {},
): Promise<DayFacts> {
  const lc = await readLifecycleFile(stateDir);
  return {
    day,
    rde: lc.kinds.includes("day_end"),
    raw: lc.kinds.includes("away"),
    trig: (await readSwitch(stateDir, "trigger")).enabled,
    coll: (await readSwitch(stateDir, "collector")).enabled,
    ho: false,
    items: false,
    flag: over.flag,
    workers: [],
  };
}
