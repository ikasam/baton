// Lifecycle stop record: `lifecycle.json` in the state dir, `{"kind":"day_end"}`.
// Child 7 writes it (day end E1); child 1 only reads it for step 0 of decide().

import { STOP_REASONS, type StopReason } from "../core/actions.ts";

export async function readLifecycleStop(stateDir: string): Promise<StopReason | undefined> {
  let text: string;
  try {
    text = await Deno.readTextFile(`${stateDir}/lifecycle.json`);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
  const kind = JSON.parse(text)?.kind;
  if (!(STOP_REASONS as readonly string[]).includes(kind)) {
    throw new Error(`lifecycle.json: unknown stop kind ${JSON.stringify(kind)}`);
  }
  return kind as StopReason;
}
