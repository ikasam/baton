// The usage collector (bt-rcq.48): turns a reading of the Claude usage windows into the
// `usage.json` that `readUsage` (usage.ts) reads. The reading is the `--json` output of the
// skill's `usage_gate.ts`:
//   {"windows":[{"name":"session","percent":2,"resets":"..."},
//               {"name":"week (all models)","percent":42,"resets":"..."}, ...], ...}
// The five-hour share is the `session` window; the week share is the `week (all models)` window,
// or, when the reading has none, the highest per-model week (the same counted week as the gate).
// Percentages (0..100) become shares (0..1). A reading that lacks either window, or has a figure
// out of range, writes NOTHING: the previous `usage.json` then goes stale and reads `unknown`,
// never a guessed number. No clock here: the caller passes `now`.

export interface UsageFile {
  week_share: number;
  five_hour_share: number;
  observed_at: string;
}

export type Collected = { ok: true; usage: UsageFile } | { ok: false; reason: string };

interface Win {
  name: string;
  percent: number;
}

const SESSION = "session";
const ALL_MODELS_WEEK = "week (all models)";
const WEEK = /^week(?: \(.+\))?$/;

const isPercent = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;

/** Parse the text of `usage_gate.ts --json`; pure. */
export function collectUsage(text: string, now: Date): Collected {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return { ok: false, reason: "the usage reading is not valid JSON" };
  }
  const windows = (o as { windows?: unknown } | null)?.windows;
  if (!Array.isArray(windows)) return { ok: false, reason: "the usage reading has no windows" };
  const wins: Win[] = [];
  for (const w of windows) {
    const r = w as { name?: unknown; percent?: unknown } | null;
    if (typeof r?.name !== "string") continue;
    if (!isPercent(r.percent)) {
      return { ok: false, reason: `window "${r.name}" has no percentage in 0..100` };
    }
    wins.push({ name: r.name, percent: r.percent });
  }
  const session = wins.filter((w) => w.name === SESSION);
  if (session.length !== 1) {
    return { ok: false, reason: "the usage reading needs exactly one session window" };
  }
  const all = wins.filter((w) => w.name === ALL_MODELS_WEEK);
  const weeks = all.length ? all : wins.filter((w) => WEEK.test(w.name));
  if (weeks.length === 0) return { ok: false, reason: "the usage reading has no week window" };
  const week = weeks.reduce((a, b) => b.percent > a.percent ? b : a);
  return {
    ok: true,
    usage: {
      week_share: week.percent / 100,
      five_hour_share: session[0].percent / 100,
      observed_at: now.toISOString(),
    },
  };
}

/** Replace `<stateDir>/usage.json` atomically (a reader never sees half a file). */
export async function writeUsage(stateDir: string, usage: UsageFile): Promise<void> {
  await Deno.mkdir(stateDir, { recursive: true });
  const path = `${stateDir}/usage.json`;
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(tmp, JSON.stringify(usage) + "\n", { createNew: true });
    await Deno.rename(tmp, path);
  } catch (e) {
    try {
      await Deno.remove(tmp);
    } catch { /* nothing to clean */ }
    throw e;
  }
}
