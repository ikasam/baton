// Regenerate the lifecycle witness fixture (several minutes: a depth-32 `fslc verify`):
//   deno task witnesses:gen
// Runs the pinned checker with the exact arguments in LIFECYCLE_WITNESS_ARGS and keeps, for each
// of the model's `reachable` properties, the witness trace (the initial state, then every action
// with the state after it), gzip-compressed, with the sha256 of the model source, the checker
// version and the verify arguments. The witness test fails when the recorded sha256 differs from
// the current model.

import {
  fixtureHeader,
  LIFECYCLE_SPEC,
  LIFECYCLE_WITNESS_ARGS,
  LIFECYCLE_WITNESS_FIXTURE,
  writeGzipJson,
} from "./conformance_lib.ts";

async function run(cmd: string, args: readonly string[]): Promise<string> {
  const out = await new Deno.Command(cmd, {
    args: [...args],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${new TextDecoder().decode(out.stderr)}`);
  }
  return new TextDecoder().decode(out.stdout);
}

interface RawStep {
  step: number;
  state: unknown;
  action?: { name: string; params: Record<string, unknown> };
}

const header = {
  ...(await fixtureHeader(await run("fslc", ["version"]), {
    ...LIFECYCLE_SPEC,
    fixture: LIFECYCLE_WITNESS_FIXTURE,
    depth: 32,
  })),
  verify_args: [...LIFECYCLE_WITNESS_ARGS],
};
const result = JSON.parse(await run("fslc", LIFECYCLE_WITNESS_ARGS));
if (result.result !== "verified") throw new Error(`verify did not pass: ${result.result}`);
const witnesses: Record<string, { witnessed_at_step: number; steps: unknown[] }> = {};
for (
  const [name, r] of Object.entries(result.reachables) as [string, {
    witnessed_at_step: number;
    witness: RawStep[];
  }][]
) {
  witnesses[name] = {
    witnessed_at_step: r.witnessed_at_step,
    steps: r.witness.map((s) => ({
      step: s.step,
      state: s.state,
      ...(s.action ? { action: { name: s.action.name, params: s.action.params } } : {}),
    })),
  };
}
const bytes = await writeGzipJson(LIFECYCLE_WITNESS_FIXTURE, { header, witnesses });
console.log(
  `wrote ${LIFECYCLE_WITNESS_FIXTURE}: ${bytes} bytes gzip, ${
    Object.keys(witnesses).length
  } witnesses`,
);
