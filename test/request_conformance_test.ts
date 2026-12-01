// Replay conformance of the request model: applyRequest must agree with every vector
// `fslc conformance spec/request.fsl` emits (spec §4). Runs from the committed fixture; when fslc
// is on PATH it also regenerates and compares.

import { assert, assertEquals } from "@std/assert";
import { fixtureHeader, REQUEST_SPEC } from "../scripts/conformance_lib.ts";
import {
  applyRequest,
  REQUEST_INIT,
  type RequestAction,
  type RequestState,
  violatedInvariants,
  violatedTransitions,
} from "../src/request/request.ts";

interface Conformance {
  states: { id: string; depth: number; state: RequestState }[];
  vectors: {
    state: string;
    action: { name: string; params: Record<string, unknown> };
    outcome: { kind: "ok" | "requires_failed"; state: RequestState };
  }[];
}

async function loadFixture(): Promise<{
  header: Record<string, unknown>;
  conformance: Conformance;
}> {
  const file = await Deno.open(REQUEST_SPEC.fixture);
  const text = await new Response(file.readable.pipeThrough(new DecompressionStream("gzip")))
    .text();
  return JSON.parse(text);
}

Deno.test("request fixture is not stale (model hash and depth)", async () => {
  const { header } = await loadFixture();
  const now = await fixtureHeader(String(header.fslc_version), REQUEST_SPEC);
  assertEquals(
    header.model_sha256,
    now.model_sha256,
    "spec/request.fsl changed: run deno task conformance:gen spec/request.fsl 12",
  );
  assertEquals(header.depth, REQUEST_SPEC.depth);
});

Deno.test("applyRequest agrees with every conformance vector", async () => {
  const { conformance } = await loadFixture();
  const byId = new Map(conformance.states.map((s) => [s.id, s.state]));
  let ok = 0;
  let refused = 0;
  for (const v of conformance.vectors) {
    const from = byId.get(v.state);
    assert(from, `unknown state ${v.state}`);
    const got = applyRequest(from, v.action as RequestAction);
    const label = `${v.state} ${v.action.name} ${JSON.stringify(v.action.params)}`;
    if (v.outcome.kind === "requires_failed") {
      assertEquals(got.ok, false, `model refuses, code accepts: ${label}`);
      refused++;
    } else {
      assert(got.ok, `model accepts, code refuses (${got.ok ? "" : got.reason}): ${label}`);
      assertEquals(got.state, v.outcome.state, `different next state: ${label}`);
      // The model's transition properties hold for every step the model itself takes.
      assertEquals(violatedTransitions(from, got.state), [], label);
      ok++;
    }
  }
  assert(ok > 0 && refused > 0);
  console.log(`request conformance vectors: ${ok} applied, ${refused} refused`);
});

Deno.test("request fixture states start at INIT and satisfy the invariants", async () => {
  const { conformance } = await loadFixture();
  assertEquals(conformance.states[0].state, REQUEST_INIT);
  for (const s of conformance.states) assertEquals(violatedInvariants(s.state), [], s.id);
});

Deno.test({
  name: "request fixture matches a fresh `fslc conformance` run",
  ignore: !(await hasFslc()),
  fn: async () => {
    const { header, conformance } = await loadFixture();
    const out = await new Deno.Command("fslc", {
      args: ["conformance", REQUEST_SPEC.model, "--depth", String(REQUEST_SPEC.depth)],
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
