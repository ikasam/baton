// `deno task test`: runs `deno test` with permission flags built from the environment.
// BATON_TEST_BEADS_ROOT (a directory for throwaway beads databases) is added to the
// write allowlist only when it is set and non-empty, so an unset variable (CI) never
// yields an empty `--allow-write` entry.

export function testArgs(root: string | undefined, extra: string[] = []): string[] {
  const write = [".scratch"];
  if (root) write.push(root);
  return [
    "test",
    "--allow-read=.",
    `--allow-write=${write.join(",")}`,
    "--allow-run=bd,fslc,deno",
    "--allow-env=BATON_HOME,HOME,PATH,BATON_BEADS_DIR,TMPDIR,BATON_TEST_BEADS_ROOT",
    ...extra,
  ];
}

if (import.meta.main) {
  const out = await new Deno.Command("deno", {
    args: testArgs(Deno.env.get("BATON_TEST_BEADS_ROOT"), Deno.args),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  Deno.exit(out.code);
}
