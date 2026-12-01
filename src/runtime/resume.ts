// Restart spec from an L6 record (spec §3.1 `resume`). The old system lost env
// (BEADS_DIR, BEADS_ACTOR, ...) when a session was restarted from a registry
// that had not kept it (sk-hr8.57, sk-fhb6). The session record now carries the
// env, and this module is the one place that turns a record back into a spec.
//
// The new session's env is the record's env plus an explicit allowlist taken
// from the current process; nothing else from the current process leaks in.
// A record key always wins over an allowlisted one. Env values are never put in
// an error message: only key names.

import type { SessionRecord } from "../log/sessions.ts";
import type { SessionSpec } from "./port.ts";

/** Process env names the restarted session may inherit. */
export const ENV_ALLOWLIST: readonly string[] = ["PATH", "HOME"];

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Throws (naming the key only) when an env entry cannot be passed on safely. */
export function checkEnv(env: Record<string, string>): void {
  for (const [k, v] of Object.entries(env)) {
    if (!KEY.test(k)) throw new Error(`invalid env key name: ${JSON.stringify(k)}`);
    if (typeof v !== "string") throw new Error(`env value of ${k} is not a string`);
    if (/[\0\r\n]/.test(v)) throw new Error(`env value of ${k} contains a NUL or newline`);
  }
}

export function buildResumeSpec(
  record: SessionRecord,
  getEnv: (name: string) => string | undefined,
  allowlist: readonly string[] = ENV_ALLOWLIST,
): SessionSpec {
  const env: Record<string, string> = {};
  for (const k of allowlist) {
    const v = getEnv(k);
    if (v !== undefined) env[k] = v;
  }
  Object.assign(env, record.env);
  checkEnv(env);
  return {
    id: record.id,
    cwd: record.cwd,
    env,
    model: record.model,
    agent_definition: record.agent_definition,
    role: record.role,
    resume: true,
  };
}
