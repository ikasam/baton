export const MODEL_PATH = "spec/task.fsl";
export const FIXTURE_PATH = "spec/results/task-conformance-d2.json.gz";
export const FIXTURE_DEPTH = 2;

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function fixtureHeader(fslcVersion: string) {
  return {
    model: MODEL_PATH,
    model_sha256: await sha256Hex(await Deno.readFile(MODEL_PATH)),
    fslc_version: fslcVersion.trim(),
    depth: FIXTURE_DEPTH,
  };
}
