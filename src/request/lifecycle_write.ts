// The lifecycle stop record written by RECEIVE `away` / `day_end` and released by `return`
// (`lifecycle.json` in the state dir, read by src/log/lifecycle.ts). Only the record: the full
// day-start / day-end / away machines are child 7. The record holds a list of independent active
// stop reasons: recording one never touches the others, and `return` removes only `away`.

import type { StopReason } from "../core/actions.ts";
import { readLifecycleStop, readLifecycleStops } from "../log/lifecycle.ts";

export type LifecycleWrite = "away" | "day_end";

async function writeStops(stateDir: string, kinds: StopReason[]): Promise<void> {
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
  try {
    // `kind` (the top priority) keeps a single-kind reader working.
    await Deno.writeTextFile(tmp, JSON.stringify({ kind: kinds[0], kinds }) + "\n", {
      createNew: true,
    });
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
 * Add `kind` to the active stops; the others are kept. `away` while `day_end` is active is
 * refused (the record is untouched). Returns the highest-priority kind now in force.
 * The file is replaced atomically (temp file + rename).
 */
export async function writeLifecycleStop(
  stateDir: string,
  kind: LifecycleWrite,
): Promise<StopReason> {
  const cur = await readLifecycleStops(stateDir);
  if (cur.includes("day_end") && kind === "away") return "day_end";
  if (cur.includes(kind)) return cur[0];
  const next = sorted([...cur, kind]);
  await writeStops(stateDir, next);
  return next[0];
}

/** `return`: release ONLY `away`. Any other active stop (day_end, quota...) stays in force. */
export async function releaseAway(
  stateDir: string,
): Promise<"released" | "none" | { kept: StopReason }> {
  const cur = await readLifecycleStops(stateDir);
  if (cur.length === 0) return "none";
  if (!cur.includes("away")) return { kept: (await readLifecycleStop(stateDir))! };
  const rest = cur.filter((k) => k !== "away");
  await writeStops(stateDir, rest);
  return rest.length ? { kept: rest[0] } : "released";
}
