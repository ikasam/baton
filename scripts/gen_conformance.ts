// Regenerate the replay conformance fixture of spec/task.fsl:
//   deno task conformance:gen
// Runs the pinned checker (`fslc conformance`) and stores its vectors,
// gzip-compressed, with the sha256 of the model source, the checker version
// and the depth. The test in test/task_conformance_test.ts fails when the
// recorded sha256 differs from the current spec/task.fsl.

import { FIXTURE_DEPTH, FIXTURE_PATH, fixtureHeader, MODEL_PATH } from "./conformance_lib.ts";

async function run(cmd: string, args: string[]): Promise<string> {
  const out = await new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${new TextDecoder().decode(out.stderr)}`);
  }
  return new TextDecoder().decode(out.stdout);
}

const header = await fixtureHeader(await run("fslc", ["version"]));
const vectors = await run("fslc", [
  "conformance",
  MODEL_PATH,
  "--depth",
  String(FIXTURE_DEPTH),
]);
const body = JSON.stringify({ header, conformance: JSON.parse(vectors) });
const gz = new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"));
const bytes = new Uint8Array(await new Response(gz).arrayBuffer());
await Deno.writeFile(FIXTURE_PATH, bytes);
console.log(`wrote ${FIXTURE_PATH}: ${bytes.length} bytes gzip, depth ${FIXTURE_DEPTH}`);
