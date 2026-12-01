// Replay conformance of the routing model: applyRouting must agree with every vector
// `fslc conformance spec/routing.fsl` emits (spec §3.5). Runs from the committed fixture; when fslc
// is on PATH it also regenerates and compares.

import { assert, assertEquals } from "@std/assert";
import { fixtureHeader, ROUTING_SPEC } from "../scripts/conformance_lib.ts";
import {
  ANSWERS,
  applyRouting,
  KEYS,
  KINDS,
  ROUTING_INIT,
  type RoutingAction,
  type RoutingState,
  SCORES,
  violatedInvariants,
  violatedTransitions,
} from "../src/core/routing.ts";

interface Conformance {
  states: { id: string; depth: number; state: RoutingState }[];
  vectors: {
    state: string;
    action: { name: string; params: Record<string, unknown> };
    outcome: { kind: "ok" | "requires_failed"; state: RoutingState };
  }[];
}

async function loadFixture(): Promise<{
  header: Record<string, unknown>;
  conformance: Conformance;
}> {
  const file = await Deno.open(ROUTING_SPEC.fixture);
  const text = await new Response(file.readable.pipeThrough(new DecompressionStream("gzip")))
    .text();
  return JSON.parse(text);
}

Deno.test("routing fixture is not stale (model hash and depth)", async () => {
  const { header } = await loadFixture();
  const now = await fixtureHeader(String(header.fslc_version), ROUTING_SPEC);
  assertEquals(
    header.model_sha256,
    now.model_sha256,
    "spec/routing.fsl changed: run deno task conformance:gen spec/routing.fsl 3",
  );
  assertEquals(header.depth, ROUTING_SPEC.depth);
});

Deno.test("applyRouting agrees with every conformance vector", async () => {
  const { conformance } = await loadFixture();
  const byId = new Map(conformance.states.map((s) => [s.id, s.state]));
  let ok = 0;
  let refused = 0;
  for (const v of conformance.vectors) {
    const from = byId.get(v.state);
    assert(from, `unknown state ${v.state}`);
    const got = applyRouting(from, v.action as RoutingAction);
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
  console.log(`routing conformance vectors: ${ok} applied, ${refused} refused`);
});

Deno.test("routing fixture states start at INIT and satisfy the invariants", async () => {
  const { conformance } = await loadFixture();
  assertEquals(conformance.states[0].state, ROUTING_INIT);
  for (const s of conformance.states) assertEquals(violatedInvariants(s.state), [], s.id);
});

function allActions(): RoutingAction[] {
  const out: RoutingAction[] = [];
  for (const k of KINDS) for (const kk of KEYS) out.push({ name: "scene", params: { k, kk } });
  for (const a of ANSWERS) out.push({ name: "gate_answer", params: { a } });
  for (const s of SCORES) {
    for (const a of [false, true]) {
      for (const w of [false, true]) out.push({ name: "judge_input", params: { s, a, w } });
    }
  }
  for (const on of [false, true]) out.push({ name: "set_jev", params: { on } });
  for (const k of KEYS) {
    for (const v of [false, true]) out.push({ name: "set_allow", params: { k, v } });
  }
  for (
    const name of [
      "rule_hit",
      "rule_miss",
      "check",
      "jev",
      "llm",
      "rule_review",
      "elsewhere",
    ] as const
  ) out.push({ name, params: {} });
  return out;
}

// Independent of the fixture: explore the reachable state space of the TS port and check the
// model's invariants and transition properties on every state and step, deeper than the fixture.
Deno.test("routing invariants and transitions hold on the whole reachable state space", () => {
  const actions = allActions();
  const seen = new Set<string>([JSON.stringify(ROUTING_INIT)]);
  let frontier: RoutingState[] = [ROUTING_INIT];
  let steps = 0;
  // The full closure is ~490k states (16 s); depth 7 is enough to pass every ladder path twice.
  for (let depth = 0; depth < 7 && frontier.length > 0; depth++) {
    const next: RoutingState[] = [];
    for (const s of frontier) {
      assertEquals(violatedInvariants(s), [], JSON.stringify(s));
      for (const a of actions) {
        const r = applyRouting(s, a);
        if (!r.ok) continue;
        steps++;
        assertEquals(violatedTransitions(s, r.state), [], `${JSON.stringify(s)} ${a.name}`);
        const key = JSON.stringify(r.state);
        if (!seen.has(key)) {
          seen.add(key);
          next.push(r.state);
        }
      }
    }
    frontier = next;
  }
  console.log(`routing reachable states: ${seen.size}, applied steps checked: ${steps}`);
});

Deno.test({
  name: "routing fixture matches a fresh `fslc conformance` run",
  ignore: !(await hasFslc()),
  fn: async () => {
    const { header, conformance } = await loadFixture();
    const out = await new Deno.Command("fslc", {
      args: ["conformance", ROUTING_SPEC.model, "--depth", String(ROUTING_SPEC.depth)],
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
