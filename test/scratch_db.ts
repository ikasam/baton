// Test helper: a throwaway beads database for store and flow tests.
//
// Safety: the database is created under $BATON_TEST_BEADS_ROOT only (never the
// repository, never the shell's BEADS_DIR), and BEADS_DIR is given to the
// child process only. Without `bd`, without that variable, or without write
// permission on it, `scratchDb()` returns a skip reason instead of a database.

import { bdEnv, defaultRunner } from "../src/store/beads.ts";

export interface ScratchDb {
  /** Absolute `.beads` directory to pass to BeadsStore. */
  beadsDir: string;
  dispose(): Promise<void>;
}

export async function bdAvailable(): Promise<boolean> {
  try {
    const o = await new Deno.Command("bd", { args: ["--version"], stdout: "null", stderr: "null" })
      .output();
    return o.success;
  } catch {
    return false;
  }
}

/** Why this environment cannot make a scratch DB, or undefined when it can. */
export async function scratchSkipReason(): Promise<string | undefined> {
  if (!(await bdAvailable())) return "bd is not on PATH";
  let root: string | undefined;
  try {
    root = Deno.env.get("BATON_TEST_BEADS_ROOT");
  } catch {
    return "no permission to read BATON_TEST_BEADS_ROOT";
  }
  if (!root) return "BATON_TEST_BEADS_ROOT is not set (a directory for throwaway beads databases)";
  const w = await Deno.permissions.query({ name: "write", path: root });
  if (w.state !== "granted") return "no write permission on BATON_TEST_BEADS_ROOT";
  return undefined;
}

/** A database, or a human-readable reason why this environment cannot make one. */
export async function scratchDb(): Promise<ScratchDb | string> {
  const reason = await scratchSkipReason();
  if (reason) return reason;
  const root = Deno.env.get("BATON_TEST_BEADS_ROOT")!;
  const dir = await Deno.makeTempDir({ dir: root, prefix: "run-" });
  const beadsDir = `${dir}/.beads`;
  const init = await new Deno.Command("bd", {
    args: ["init", "--skip-agents", "--skip-hooks", "--prefix", "t", "--quiet"],
    clearEnv: true,
    env: bdEnv(beadsDir, undefined),
    cwd: dir,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!init.success) {
    await Deno.remove(dir, { recursive: true });
    throw new Error(`bd init failed: ${new TextDecoder().decode(init.stderr)}`);
  }
  return { beadsDir, dispose: () => Deno.remove(dir, { recursive: true }) };
}

/** Run a raw bd command against the scratch DB (for test setup). */
export async function bd(db: ScratchDb, ...args: string[]): Promise<string> {
  const r = await defaultRunner(args, db.beadsDir);
  if (r.code !== 0) throw new Error(`bd ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

/** Create an issue and return its id. */
export async function createIssue(
  db: ScratchDb,
  title: string,
  ...extra: string[]
): Promise<string> {
  const out = JSON.parse(await bd(db, "create", title, ...extra));
  return Array.isArray(out) ? out[0].id : out.id;
}

/** A temp dir under .scratch for tests that need no bd. */
export async function tempDir(): Promise<string> {
  await Deno.mkdir(".scratch", { recursive: true });
  return await Deno.makeTempDir({ dir: ".scratch", prefix: "tmp-" });
}
