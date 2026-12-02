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

/**
 * The lifecycle model's fixture. Depth 1 only (42 states, 3570 vectors): depth 2 is ~100k vectors
 * / ~199 MB of JSON. The S/E chains it cannot reach are covered by the witness fixture.
 */
export const LIFECYCLE_SPEC: ConformanceSpec = {
  model: "spec/lifecycle.fsl",
  fixture: "spec/results/lifecycle-conformance-d1.json.gz",
  depth: 1,
};

/** The lifecycle witness fixture: the `reachable` witnesses of `fslc verify` at depth 32. */
export const LIFECYCLE_WITNESS_FIXTURE = "spec/results/lifecycle-witnesses.json.gz";
/** The exact `fslc verify` arguments (after the `fslc` command) that emit the witnesses. */
export const LIFECYCLE_WITNESS_ARGS: readonly string[] = [
  "verify",
  "spec/lifecycle.fsl",
  "--depth",
  "32",
  "--exclude-property",
  "L_stop_reached",
  "--exclude-property",
  "L_e3_completes",
  "--exclude-property",
  "L_day_end",
  "--exclude-property",
  "L_day_start",
  "--exclude-property",
  "L_r6_woken",
  "--exclude-property",
  "L_rpend_at_day_start",
];

/** Read a gzip-compressed JSON fixture. */
export async function readGzipJson<T>(path: string): Promise<T> {
  const file = await Deno.open(path);
  const text = await new Response(file.readable.pipeThrough(new DecompressionStream("gzip")))
    .text();
  return JSON.parse(text) as T;
}

export async function writeGzipJson(path: string, value: unknown): Promise<number> {
  const gz = new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(gz).arrayBuffer());
  await Deno.writeFile(path, bytes);
  return bytes.length;
}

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
