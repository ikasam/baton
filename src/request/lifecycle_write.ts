// The lifecycle stop record (`lifecycle.json` in the state dir, read by src/log/lifecycle.ts).
//
// Two writers:
//  - `replaceMachineRecord`: the day machine's E1 (src/day/steps.ts). It REPLACES the record of the
//    machine's kinds (`day_end`, `away`) with one record of kind `<k>` and a fresh instance id;
//    `quota` is outside the machine and is kept as it is.
//  - `writeLifecycleStop` / `releaseAway`: the legacy helpers (the record without an instance id).
//    RECEIVE `away` / `day_end` no longer call them (they BEGIN the machine); `return` calls
//    `releaseAway` only outside the machine (a legacy `away` record with no `away` phase).
//  - `releaseMachineRecord`: S2 of the day start / return releases the machine's record.
// The record holds a list of independent active stop reasons: recording one never touches the
// others.

import type { StopReason } from "../core/actions.ts";
import { MACHINE_KINDS, readLifecycleFile } from "../log/lifecycle.ts";

export type LifecycleWrite = "away" | "day_end";

async function writeStops(
  stateDir: string,
  kinds: StopReason[],
  record?: string,
): Promise<void> {
  const path = `${stateDir}/lifecycle.json`;
  if (kinds.length === 0) {
    try {
      await Deno.remove(path);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
    return;
  }
  await Deno.mkdir(stateDir, { recursive: true });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  const keep = record !== undefined && kinds.some((k) => MACHINE_KINDS.includes(k));
  try {
    // `kind` (the top priority) keeps a single-kind reader working.
    await Deno.writeTextFile(
      tmp,
      JSON.stringify({ kind: kinds[0], kinds, ...(keep ? { record } : {}) }) + "\n",
      { createNew: true },
    );
    await Deno.rename(tmp, path);
  } catch (e) {
    try {
      await Deno.remove(tmp);
    } catch { /* nothing to clean */ }
    throw e;
  }
}

const PRIORITY: StopReason[] = ["day_end", "quota", "away"];
const sorted = (k: StopReason[]) =>
  [...new Set(k)].sort((a, b) => PRIORITY.indexOf(a) - PRIORITY.indexOf(b));

/**
 * E1: write the record of kind `kind` with the instance id `record`, replacing any record of the
 * machine's kinds (day end entered from away drops `away`); other kinds (`quota`) are kept.
 * Idempotent: the same kind and id again writes the same file. The file is replaced atomically.
 */
export async function replaceMachineRecord(
  stateDir: string,
  kind: LifecycleWrite,
  record: string,
): Promise<void> {
  const cur = await readLifecycleFile(stateDir);
  const rest = cur.kinds.filter((k) => !MACHINE_KINDS.includes(k));
  await writeStops(stateDir, sorted([...rest, kind]), record);
}

/**
 * S2: release the record of the machine's kinds (`day_end` or `away`, whether its shutdown
 * completed or not). Other kinds (`quota`) are kept. Returns the kinds that were released
 * (empty = there was no machine record). Idempotent.
 */
export async function releaseMachineRecord(stateDir: string): Promise<StopReason[]> {
  const file = await readLifecycleFile(stateDir);
  const released = file.kinds.filter((k) => MACHINE_KINDS.includes(k));
  if (released.length === 0) return [];
  await writeStops(stateDir, file.kinds.filter((k) => !MACHINE_KINDS.includes(k)));
  return released;
}

/**
 * Legacy: add `kind` to the active stops; the others are kept. `away` while `day_end` is active is
 * refused (the record is untouched). Returns the highest-priority kind now in force.
 * The file is replaced atomically (temp file + rename).
 */
export async function writeLifecycleStop(
  stateDir: string,
  kind: LifecycleWrite,
): Promise<StopReason> {
  const file = await readLifecycleFile(stateDir);
  const cur = file.kinds;
  if (cur.includes("day_end") && kind === "away") return "day_end";
  if (cur.includes(kind)) return cur[0];
  const next = sorted([...cur, kind]);
  await writeStops(stateDir, next, file.record);
  return next[0];
}

/** `return`: release ONLY `away`. Any other active stop (day_end, quota...) stays in force. */
export async function releaseAway(
  stateDir: string,
): Promise<"released" | "none" | { kept: StopReason }> {
  const file = await readLifecycleFile(stateDir);
  const cur = file.kinds;
  if (cur.length === 0) return "none";
  if (!cur.includes("away")) return { kept: cur[0] };
  const rest = cur.filter((k) => k !== "away");
  await writeStops(stateDir, rest, file.record);
  return rest.length ? { kept: rest[0] } : "released";
}
