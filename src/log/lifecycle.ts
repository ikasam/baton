// Lifecycle stop record: `lifecycle.json` in the state dir. Several independent stop reasons can be
// active at once (quota and away, say), so the record is `{"kinds":["quota","away"]}`; the old
// single-kind form `{"kind":"day_end"}` is still read (and writers add `kind`, the highest-priority
// active one, so an old reader keeps working). decide()'s step 0 reads the highest-priority active
// kind.
//
// A record of the machine's kinds (`day_end`, `away`) also carries `record`: the id of the record
// INSTANCE (a fresh uuid per day-end / away E1, src/day/steps.ts). Every STOP action issued under it
// carries `input.record = <id>`, so E2 can skip a worker whose last action is already STOP <k>
// under this instance. `quota` is outside the machine: it has no instance id.

import { STOP_REASONS, type StopReason } from "../core/actions.ts";

/** Highest priority first: day_end > quota > away (others never appear in the record today). */
const PRIORITY: readonly StopReason[] = ["day_end", "quota", "away"];

const known = (v: unknown): v is StopReason =>
  (STOP_REASONS as readonly string[]).includes(v as string);

/** The stop kinds the day machine owns; E1 replaces these and nothing else. */
export const MACHINE_KINDS: readonly StopReason[] = ["day_end", "away"];

export interface LifecycleFile {
  /** Every active stop reason, highest priority first. */
  kinds: StopReason[];
  /** The record instance of the machine's kind, when the file has one. */
  record?: string;
}

/** Read and validate `lifecycle.json`; a missing file is no stop. */
export async function readLifecycleFile(stateDir: string): Promise<LifecycleFile> {
  let text: string;
  try {
    text = await Deno.readTextFile(`${stateDir}/lifecycle.json`);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return { kinds: [] };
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
  const kinds = [...set].sort((a, b) => rank(a) - rank(b));
  const record = typeof rec?.record === "string" && kinds.some((k) => MACHINE_KINDS.includes(k))
    ? rec.record
    : undefined;
  return { kinds, record };
}

/** Every active stop reason in the record, highest priority first. */
export async function readLifecycleStops(stateDir: string): Promise<StopReason[]> {
  return (await readLifecycleFile(stateDir)).kinds;
}

/** The highest-priority active stop reason, or undefined when none. */
export async function readLifecycleStop(stateDir: string): Promise<StopReason | undefined> {
  return (await readLifecycleStops(stateDir))[0];
}

/**
 * The record instance id of the active day_end / away record (what STOP actions carry as
 * `input.record`), or undefined when the active stops have none (quota only, a legacy record).
 */
export async function readLifecycleRecord(stateDir: string): Promise<string | undefined> {
  return (await readLifecycleFile(stateDir)).record;
}
