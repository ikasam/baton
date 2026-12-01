// Regenerate a replay conformance fixture:
//   deno task conformance:gen                              (spec/task.fsl, depth 2)
//   deno task conformance:gen spec/request.fsl 12       (another model and depth)
// Arguments: [model [depth [fixture-path]]]. Runs the pinned checker (`fslc conformance`) and
// stores its vectors, gzip-compressed, with the sha256 of the model source, the checker version
// and the depth. The conformance tests fail when the recorded sha256 differs from the current
// model. Writing under spec/results needs the task's permissions (--allow-write=spec/results).

import { defaultFixturePath, fixtureHeader, TASK_SPEC } from "./conformance_lib.ts";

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

const model = Deno.args[0] ?? TASK_SPEC.model;
const depth = Deno.args[1] === undefined ? TASK_SPEC.depth : Number(Deno.args[1]);
if (!Number.isInteger(depth) || depth < 1) throw new Error(`bad depth: ${Deno.args[1]}`);
const fixture = Deno.args[2] ??
  (model === TASK_SPEC.model && depth === TASK_SPEC.depth
    ? TASK_SPEC.fixture
    : defaultFixturePath(model, depth));

const header = await fixtureHeader(await run("fslc", ["version"]), { model, fixture, depth });
const vectors = await run("fslc", ["conformance", model, "--depth", String(depth)]);
const body = JSON.stringify({ header, conformance: JSON.parse(vectors) });
const gz = new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"));
const bytes = new Uint8Array(await new Response(gz).arrayBuffer());
await Deno.writeFile(fixture, bytes);
console.log(`wrote ${fixture}: ${bytes.length} bytes gzip, depth ${depth}`);
