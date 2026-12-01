// Lifecycle stop record: `lifecycle.json` in the state dir. Several independent stop reasons can be
// active at once (quota and away, say), so the record is `{"kinds":["quota","away"]}`; the old
// single-kind form `{"kind":"day_end"}` is still read (and writers add `kind`, the highest-priority
// active one, so an old reader keeps working). Child 7 writes it; decide()'s step 0 reads the
// highest-priority active kind.

import { STOP_REASONS, type StopReason } from "../core/actions.ts";

/** Highest priority first: day_end > quota > away (others never appear in the record today). */
const PRIORITY: readonly StopReason[] = ["day_end", "quota", "away"];

const known = (v: unknown): v is StopReason =>
  (STOP_REASONS as readonly string[]).includes(v as string);

/** Every active stop reason in the record, highest priority first. */
export async function readLifecycleStops(stateDir: string): Promise<StopReason[]> {
  let text: string;
  try {
    text = await Deno.readTextFile(`${stateDir}/lifecycle.json`);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return [];
    throw e;
  }
  const rec = JSON.parse(text);
  const raw: unknown[] = Array.isArray(rec?.kinds) ? rec.kinds : [rec?.kind];
  for (const k of raw) {
    if (!known(k)) throw new Error(`lifecycle.json: unknown stop kind ${JSON.stringify(k)}`);
  }
  const set = new Set(raw as StopReason[]);
  const rank = (k: StopReason) => {
    const i = PRIORITY.indexOf(k);
    return i < 0 ? PRIORITY.length : i;
  };
  return [...set].sort((a, b) => rank(a) - rank(b));
}

/** The highest-priority active stop reason, or undefined when none. */
export async function readLifecycleStop(stateDir: string): Promise<StopReason | undefined> {
  return (await readLifecycleStops(stateDir))[0];
}
