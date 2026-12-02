// Shared by scripts/gen_conformance.ts and the conformance tests. The defaults are the task
// model's fixture; another model passes its own `ConformanceSpec`.

export interface ConformanceSpec {
  model: string;
  fixture: string;
  depth: number;
}

export const TASK_SPEC: ConformanceSpec = {
  model: "spec/task.fsl",
  fixture: "spec/results/task-conformance-d2.json.gz",
  depth: 2,
};

/** The request model's fixture: depth 12 reaches every state and the saturated counters. */
export const REQUEST_SPEC: ConformanceSpec = {
  model: "spec/request.fsl",
  fixture: "spec/results/request-conformance-d12.json.gz",
  depth: 12,
};

/**
 * The routing model's fixture. Depth 3 (about 62k vectors, both applied and refused): depth 4 is
 * 153k vectors / 67 MB of JSON; depth 2 never reaches the check, gate or review steps.
 */
export const ROUTING_SPEC: ConformanceSpec = {
  model: "spec/routing.fsl",
  fixture: "spec/results/routing-conformance-d3.json.gz",
  depth: 3,
};

export const MODEL_PATH = TASK_SPEC.model;
export const FIXTURE_PATH = TASK_SPEC.fixture;
export const FIXTURE_DEPTH = TASK_SPEC.depth;

/** `spec/results/<name>-conformance-d<depth>.json.gz` for a model path `spec/<name>.fsl`. */
export function defaultFixturePath(model: string, depth: number): string {
  const name = model.replace(/^.*\//, "").replace(/\.fsl$/, "");
  return `spec/results/${name}-conformance-d${depth}.json.gz`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function fixtureHeader(fslcVersion: string, spec: ConformanceSpec = TASK_SPEC) {
  return {
    model: spec.model,
    model_sha256: await sha256Hex(await Deno.readFile(spec.model)),
    fslc_version: fslcVersion.trim(),
    depth: spec.depth,
  };
}
