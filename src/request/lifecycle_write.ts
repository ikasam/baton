// The lifecycle stop record written by RECEIVE `away` / `day_end` and released by `return`
// (`lifecycle.json` in the state dir, read by src/log/lifecycle.ts). Only the record: the full
// day-start / day-end / away machines are child 7.

import { STOP_REASONS, type StopReason } from "../core/actions.ts";
import { readLifecycleStop } from "../log/lifecycle.ts";

export type LifecycleWrite = "away" | "day_end";

/**
 * Write the record. `day_end` is never downgraded to `away`. Returns the kind now in force.
 * The file is replaced atomically (temp file + rename).
 */
export async function writeLifecycleStop(
  stateDir: string,
  kind: LifecycleWrite,
): Promise<StopReason> {
  const cur = await readLifecycleStop(stateDir);
  if (cur === "day_end" && kind === "away") return cur;
  await Deno.mkdir(stateDir, { recursive: true });
  const path = `${stateDir}/lifecycle.json`;
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(tmp, JSON.stringify({ kind }) + "\n", { createNew: true });
    await Deno.rename(tmp, path);
  } catch (e) {
    try {
      await Deno.remove(tmp);
    } catch { /* nothing to clean */ }
    throw e;
  }
  return kind;
}

/** `return`: release an `away` record. Any other kind (day_end, quota...) stays in force. */
export async function releaseAway(
  stateDir: string,
): Promise<"released" | "none" | { kept: StopReason }> {
  const cur = await readLifecycleStop(stateDir);
  if (cur === undefined) return "none";
  if (cur !== "away") {
    if (!(STOP_REASONS as readonly string[]).includes(cur)) return "none";
    return { kept: cur };
  }
  await Deno.remove(`${stateDir}/lifecycle.json`);
  return "released";
}
