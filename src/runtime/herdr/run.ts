// The command runner the Herdr adapter shells out through. Injectable: tests use
// a recorded fake; the real one runs the `herdr` binary.

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `herdr <args>`. Rejects only when herdr cannot be started or times out. */
export type Runner = (args: readonly string[]) => Promise<RunResult>;

/** Seconds a single herdr call may take (`agent start` itself waits up to 30). */
const CALL_TIMEOUT_MS = 90_000;

export const realRunner: Runner = async (args) => {
  const out = await new Deno.Command("herdr", {
    args: [...args],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  }).output();
  const dec = new TextDecoder();
  return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr) };
};
