import { assertEquals, assertThrows } from "./deps.ts";
import type { SessionRecord } from "../src/log/sessions.ts";
import type { SessionSpec } from "../src/runtime/port.ts";
import { buildResumeSpec, ENV_ALLOWLIST } from "../src/runtime/resume.ts";

const record: SessionRecord = {
  id: "11111111-1111-4111-8111-111111111111",
  runtime: "herdr",
  handle: "w1:p9",
  cwd: "/work/repo",
  env: { BEADS_DIR: "/work/repo/.beads", BEADS_ACTOR: "worker-1", CLAUDE_CONFIG_DIR: "/cfg" },
  model: "sonnet",
  agent_definition: "worker-agents:dispatch-worker",
  role: "worker",
  state: "stopped",
};

// The process env of the caller: has things that must not leak, and PATH/HOME.
const proc: Record<string, string> = {
  PATH: "/usr/bin",
  HOME: "/h",
  AWS_SECRET_ACCESS_KEY: "must-not-leak",
  BEADS_DIR: "/other/.beads", // the record wins over this
};
const getEnv = (k: string) => proc[k];

Deno.test("resume spec: cwd, env, model and agent definition come from the record", () => {
  const spec = buildResumeSpec(record, getEnv);
  assertEquals(spec.cwd, "/work/repo");
  assertEquals(spec.model, "sonnet");
  assertEquals(spec.agent_definition, "worker-agents:dispatch-worker");
  assertEquals(spec.id, record.id);
  assertEquals(spec.resume, true);
  for (const k of Object.keys(record.env)) assertEquals(spec.env[k], record.env[k]);
});

Deno.test("resume spec: env is the record's plus the allowlist only", () => {
  const spec = buildResumeSpec(record, getEnv);
  assertEquals(spec.env, { ...record.env, PATH: "/usr/bin", HOME: "/h" });
  assertEquals("AWS_SECRET_ACCESS_KEY" in spec.env, false);
  assertEquals(ENV_ALLOWLIST, ["PATH", "HOME"]);
});

Deno.test("resume spec: a record key beats the same name in the process env", () => {
  const rec = { ...record, env: { ...record.env, PATH: "/record/bin" } };
  assertEquals(buildResumeSpec(rec, getEnv).env.PATH, "/record/bin");
});

Deno.test("resume spec: an unset allowlisted name is omitted, not empty", () => {
  const spec = buildResumeSpec(record, (k) => k === "PATH" ? "/p" : undefined);
  assertEquals("HOME" in spec.env, false);
});

Deno.test("resume spec: a bad env entry is reported by key name, never by value", () => {
  const rec = { ...record, env: { GOOD: "ok", BAD: "line1\nsecret-value" } };
  const e = assertThrows(() => buildResumeSpec(rec, getEnv));
  const msg = (e as Error).message;
  assertEquals(msg.includes("BAD"), true);
  assertEquals(msg.includes("secret-value"), false);
  assertThrows(() => buildResumeSpec({ ...record, env: { "a b": "x" } }, getEnv));
});

Deno.test("resume through a fake runtime: it sees exactly that spawn spec", async () => {
  const spawned: SessionSpec[] = [];
  const fake = {
    resume(r: SessionRecord): Promise<SessionRecord> {
      spawned.push(buildResumeSpec(r, getEnv));
      return Promise.resolve({ ...r, handle: "w1:p10", state: "resuming" });
    },
  };
  const out = await fake.resume(record);
  assertEquals(out.handle, "w1:p10");
  assertEquals(spawned[0].env.BEADS_DIR, "/work/repo/.beads");
  assertEquals(spawned[0].env.BEADS_ACTOR, "worker-1");
});
