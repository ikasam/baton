// E7: the periodic trigger for `baton tick` and the L7 telemetry collector (spec Appendix A E7, §7
// O5/O8). baton OWNS the state: `trigger.json` and `collector.json` in the state dir
//
//   { version: 1, enabled: false, record, at, hook: "not_configured" | "ran" }
//
// A missing file means enabled (the model's init: `trig = coll = true`). `baton tick` does nothing
// while `trigger.json` says disabled. Whatever actually schedules `tick` or runs the collector is
// outside baton (no cron is created: O5/O8), so the day end also runs an OPTIONAL configured hook
// command per switch, read from `<state dir>/hooks.json`:
//
//   { "trigger_disable": ["prog", "arg", ...], "collector_stop": ["prog", ...] }
//
// (argument vectors, no shell). The result is always recorded explicitly: `not_configured` when
// the file or the key is absent, `ran` when the hook exited 0. A hook that fails (or a hooks file
// that does not parse) fails the step: it is never recorded as `not_configured` or `ran`. Hooks
// should be idempotent: a crash between the hook and the state write runs it again on the retry.
//
// S9 (the day start) is the mirror image: `enableSwitch` runs the optional hooks
//   { "trigger_enable": [...], "collector_start": [...] }
// and then writes `{ enabled: true, record, at, hook }` (the same two results, never a silent ok).

export type Switch = "trigger" | "collector";

const FILE: Record<Switch, string> = { trigger: "trigger.json", collector: "collector.json" };
const DISABLE_KEY: Record<Switch, string> = {
  trigger: "trigger_disable",
  collector: "collector_stop",
};
const ENABLE_KEY: Record<Switch, string> = {
  trigger: "trigger_enable",
  collector: "collector_start",
};

export interface SwitchState {
  version: 1;
  enabled: boolean;
  record?: string;
  at?: string;
  hook?: "not_configured" | "ran";
}

/** Read a switch; a missing file is enabled, a file that does not parse is an error. */
export async function readSwitch(stateDir: string, sw: Switch): Promise<SwitchState> {
  let text: string;
  try {
    text = await Deno.readTextFile(`${stateDir}/${FILE[sw]}`);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return { version: 1, enabled: true };
    throw e;
  }
  const o = JSON.parse(text);
  if (o?.version !== 1 || typeof o.enabled !== "boolean") {
    throw new Error(`${FILE[sw]} is not a switch record`);
  }
  return o as SwitchState;
}

export async function writeSwitch(stateDir: string, sw: Switch, s: SwitchState): Promise<void> {
  const path = `${stateDir}/${FILE[sw]}`;
  await Deno.mkdir(stateDir, { recursive: true });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(tmp, JSON.stringify(s) + "\n", { createNew: true });
    await Deno.rename(tmp, path);
  } catch (e) {
    try {
      await Deno.remove(tmp);
    } catch { /* nothing to clean */ }
    throw e;
  }
}

/** The configured hook of a switch: undefined = not configured; throws when the file is unusable. */
export async function readHook(
  stateDir: string,
  sw: Switch,
  enable = false,
): Promise<string[] | undefined> {
  const HOOK_KEY = enable ? ENABLE_KEY : DISABLE_KEY;
  let text: string;
  try {
    text = await Deno.readTextFile(`${stateDir}/hooks.json`);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
  const o = JSON.parse(text);
  if (typeof o !== "object" || o === null || Array.isArray(o)) {
    throw new Error("hooks.json is not an object");
  }
  const v = (o as Record<string, unknown>)[HOOK_KEY[sw]];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "string")) {
    throw new Error(`hooks.json: ${HOOK_KEY[sw]} must be a non-empty list of strings`);
  }
  return v as string[];
}

export type RunHook = (argv: string[]) => Promise<{ code: number }>;

/** The default hook runner: the argument vector as it is, no shell. */
export const runHookCommand: RunHook = async (argv) => {
  const out = await new Deno.Command(argv[0], {
    args: argv.slice(1),
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).output();
  return { code: out.code };
};

export type DisableResult =
  | { ok: true; already: boolean; hook: "not_configured" | "ran" }
  | { ok: false; error: string };

/** Disable one switch under `record`: the hook (if configured) first, then the baton-owned state. */
export function disableSwitch(
  stateDir: string,
  sw: Switch,
  record: string,
  at: string,
  run: RunHook | undefined,
): Promise<DisableResult> {
  return setSwitch(stateDir, sw, record, at, run, false);
}

/** Enable one switch under `record` (S9): the hook (if configured) first, then the state. */
export function enableSwitch(
  stateDir: string,
  sw: Switch,
  record: string,
  at: string,
  run: RunHook | undefined,
): Promise<DisableResult> {
  return setSwitch(stateDir, sw, record, at, run, true);
}

async function setSwitch(
  stateDir: string,
  sw: Switch,
  record: string,
  at: string,
  run: RunHook | undefined,
  enable: boolean,
): Promise<DisableResult> {
  const HOOK_KEY = enable ? ENABLE_KEY : DISABLE_KEY;
  let cur: SwitchState;
  try {
    cur = await readSwitch(stateDir, sw);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (cur.enabled === enable && cur.record === record) {
    return { ok: true, already: true, hook: cur.hook ?? "not_configured" };
  }
  let hook: string[] | undefined;
  try {
    hook = await readHook(stateDir, sw, enable);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  let result: "not_configured" | "ran" = "not_configured";
  if (hook) {
    if (!run) {
      return { ok: false, error: `${HOOK_KEY[sw]} is configured but no runner is available` };
    }
    try {
      const r = await run(hook);
      if (r.code !== 0) return { ok: false, error: `${HOOK_KEY[sw]} exited ${r.code}` };
    } catch (e) {
      return {
        ok: false,
        error: `${HOOK_KEY[sw]} failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    result = "ran";
  }
  await writeSwitch(stateDir, sw, { version: 1, enabled: enable, record, at, hook: result });
  return { ok: true, already: false, hook: result };
}
