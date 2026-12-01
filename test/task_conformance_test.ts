// Replay conformance: the TypeScript transition function must agree with
// every vector `fslc conformance spec/task.fsl` emits (spec §4). Runs in CI
// from the committed fixture; when fslc is on PATH it also regenerates and
// compares.

import { assert, assertEquals } from "@std/assert";
import {
  FIXTURE_DEPTH,
  FIXTURE_PATH,
  fixtureHeader,
  MODEL_PATH,
} from "../scripts/conformance_lib.ts";
import {
  applyTask,
  INIT,
  type TaskAction,
  type TaskState,
  violatedInvariants,
} from "../src/core/task.ts";

interface Conformance {
  states: { id: string; depth: number; state: TaskState }[];
  vectors: {
    state: string;
    action: { name: string; params: Record<string, unknown> };
    outcome: { kind: "ok" | "requires_failed"; state: TaskState };
  }[];
}

async function loadFixture(): Promise<{
  header: Record<string, unknown>;
  conformance: Conformance;
}> {
  const file = await Deno.open(FIXTURE_PATH);
  const text = await new Response(file.readable.pipeThrough(new DecompressionStream("gzip")))
    .text();
  return JSON.parse(text);
}

Deno.test("fixture is not stale (model hash and depth)", async () => {
  const { header } = await loadFixture();
  const now = await fixtureHeader(String(header.fslc_version));
  assertEquals(
    header.model_sha256,
    now.model_sha256,
    "spec/task.fsl changed: run deno task conformance:gen",
  );
  assertEquals(header.depth, FIXTURE_DEPTH);
});

Deno.test("applyTask agrees with every conformance vector", async () => {
  const { conformance } = await loadFixture();
  const byId = new Map(conformance.states.map((s) => [s.id, s.state]));
  let ok = 0;
  let refused = 0;
  for (const v of conformance.vectors) {
    const from = byId.get(v.state);
    assert(from, `unknown state ${v.state}`);
    const got = applyTask(from, v.action as TaskAction);
    const label = `${v.state} ${v.action.name} ${JSON.stringify(v.action.params)}`;
    if (v.outcome.kind === "requires_failed") {
      assertEquals(got.ok, false, `model refuses, code accepts: ${label}`);
      refused++;
    } else {
      assert(got.ok, `model accepts, code refuses (${got.ok ? "" : got.reason}): ${label}`);
      assertEquals(got.state, v.outcome.state, `different next state: ${label}`);
      ok++;
    }
  }
  assert(ok > 0 && refused > 0);
  console.log(`conformance vectors: ${ok} applied, ${refused} refused`);
});

Deno.test("fixture states are reached by applyTask from INIT", async () => {
  const { conformance } = await loadFixture();
  const key = (s: TaskState) => JSON.stringify(s);
  assertEquals(key(conformance.states[0].state), key(INIT));
  for (const s of conformance.states) assertEquals(violatedInvariants(s.state), [], s.id);
});

Deno.test({
  name: "fixture matches a fresh `fslc conformance` run",
  ignore: !(await hasFslc()),
  fn: async () => {
    const { header, conformance } = await loadFixture();
    const out = await new Deno.Command("fslc", {
      args: ["conformance", MODEL_PATH, "--depth", String(FIXTURE_DEPTH)],
      stdout: "piped",
    }).output();
    assert(out.success);
    const fresh = JSON.parse(new TextDecoder().decode(out.stdout));
    assertEquals(fresh, conformance);
    const ver = await new Deno.Command("fslc", { args: ["version"], stdout: "piped" }).output();
    assertEquals(new TextDecoder().decode(ver.stdout).trim(), header.fslc_version);
  },
});

async function hasFslc(): Promise<boolean> {
  try {
    const o = await new Deno.Command("fslc", { args: ["version"], stdout: "null", stderr: "null" })
      .output();
    return o.success;
  } catch {
    return false;
  }
}
