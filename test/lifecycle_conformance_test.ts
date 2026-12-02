// Replay conformance of the lifecycle model: applyLifecycle must agree with every vector
// `fslc conformance spec/lifecycle.fsl --depth 1` emits (spec Appendix A, 3.1, 3.2). Runs from the
// committed fixture; when fslc is on PATH it also regenerates and compares. Depth 1 never reaches
// the S/E chains: those are checked by lifecycle_witness_test.ts and lifecycle_walk_test.ts.

import { assert, assertEquals } from "@std/assert";
import { fixtureHeader, LIFECYCLE_SPEC, readGzipJson } from "../scripts/conformance_lib.ts";
import {
  allLifecycleActions,
  applyLifecycle,
  LIFECYCLE_ACTIONS,
  LIFECYCLE_INIT,
  type LifecycleAction,
  type LifecycleState,
  violatedInvariants,
  violatedTransitions,
} from "../src/core/lifecycle.ts";

interface Conformance {
  states: { id: string; depth: number; state: LifecycleState }[];
  vectors: {
    state: string;
    action: { name: string; params: Record<string, unknown> };
    outcome: { kind: "ok" | "requires_failed"; state: LifecycleState };
  }[];
}

const loadFixture = () =>
  readGzipJson<{ header: Record<string, unknown>; conformance: Conformance }>(
    LIFECYCLE_SPEC.fixture,
  );

Deno.test("lifecycle fixture is not stale (model hash and depth)", async () => {
  const { header } = await loadFixture();
  const now = await fixtureHeader(String(header.fslc_version), LIFECYCLE_SPEC);
  assertEquals(
    header.model_sha256,
    now.model_sha256,
    "spec/lifecycle.fsl changed: run deno task conformance:gen spec/lifecycle.fsl 1",
  );
  assertEquals(header.depth, LIFECYCLE_SPEC.depth);
});

Deno.test("applyLifecycle agrees with every conformance vector", async () => {
  const { conformance } = await loadFixture();
  const byId = new Map(conformance.states.map((s) => [s.id, s.state]));
  let ok = 0;
  let refused = 0;
  const names = new Set<string>();
  for (const v of conformance.vectors) {
    const from = byId.get(v.state);
    assert(from, `unknown state ${v.state}`);
    const got = applyLifecycle(from, v.action as LifecycleAction);
    const label = `${v.state} ${v.action.name} ${JSON.stringify(v.action.params)}`;
    names.add(v.action.name);
    if (v.outcome.kind === "requires_failed") {
      assertEquals(got.ok, false, `model refuses, code accepts: ${label}`);
      refused++;
    } else {
      assert(got.ok, `model accepts, code refuses (${got.ok ? "" : got.reason}): ${label}`);
      assertEquals(got.state, v.outcome.state, `different next state: ${label}`);
      assertEquals(violatedTransitions(from, got.state), [], label);
      ok++;
    }
  }
  assert(ok > 0 && refused > 0);
  // Every operation is tried (applied or refused) from the states of the fixture.
  assertEquals([...names].sort(), [...LIFECYCLE_ACTIONS].sort());
  console.log(`lifecycle conformance vectors: ${ok} applied, ${refused} refused`);
});

Deno.test("lifecycle fixture states start at INIT and satisfy the invariants", async () => {
  const { conformance } = await loadFixture();
  assertEquals(conformance.states[0].state, LIFECYCLE_INIT);
  for (const s of conformance.states) assertEquals(violatedInvariants(s.state), [], s.id);
});

Deno.test("the parameter space of the port is the model's (85 instantiations)", async () => {
  const { conformance } = await loadFixture();
  const mine = new Set(allLifecycleActions().map((a) => `${a.name} ${JSON.stringify(a.params)}`));
  assertEquals(mine.size, 85);
  const theirs = new Set(
    conformance.vectors.filter((v) => v.state === conformance.states[0].id)
      .map((v) => `${v.action.name} ${JSON.stringify(v.action.params)}`),
  );
  // The fixture lists params in the checker's key order: compare as sets of normalized JSON.
  const norm = (k: string) => {
    const i = k.indexOf(" ");
    const p = JSON.parse(k.slice(i + 1)) as Record<string, unknown>;
    return `${k.slice(0, i)} ${JSON.stringify(Object.fromEntries(Object.entries(p).sort()))}`;
  };
  assertEquals([...mine].map(norm).sort(), [...theirs].map(norm).sort());
});

Deno.test({
  name: "lifecycle fixture matches a fresh `fslc conformance` run",
  ignore: !(await hasFslc()),
  fn: async () => {
    const { header, conformance } = await loadFixture();
    const out = await new Deno.Command("fslc", {
      args: ["conformance", LIFECYCLE_SPEC.model, "--depth", String(LIFECYCLE_SPEC.depth)],
      stdout: "piped",
    }).output();
    assert(out.success);
    assertEquals(JSON.parse(new TextDecoder().decode(out.stdout)), conformance);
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
