// The pinned release of the running baton (spec §6 step 3, the self-hosting rule): the baton that
// runs is a tagged build installed OUTSIDE the repository, never the worktree being edited.
//
//   deno run --allow-read --allow-write=<root> --allow-run=git,tar,deno \
//     scripts/release.ts install <tag> --root <root> [--repo <git dir>]   # build <tag>, not switch
//   ... scripts/release.ts switch <tag> --root <root>                      # make <tag> current
//   ... scripts/release.ts rollback --root <root>                          # back to the previous one
//   ... scripts/release.ts status --root <root>
//
// Layout under <root>: `releases/<tag>/baton` (a `deno compile` binary) and `RELEASE.json`,
// `current` and `previous` (files holding a tag: the release in use, and the one it replaced at the
// last switch), `history.jsonl` (one line per switch) and `bin/baton` (a wrapper that runs the
// current release: the one entry to put on a PATH). The build reads the tag with `git archive`, so
// the working tree of the repository is never used. Nothing here touches PATH, the shell profile or
// any settings: where <root> is, and putting `<root>/bin` on a PATH, are the caller's (gated)
// decisions.

export interface ReleaseDeps {
  /** Runs a program with no shell and returns its stdout; throws on a non-zero exit. */
  run(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; stdin?: Uint8Array },
  ): Promise<Uint8Array>;
  now(): Date;
}

const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const dec = new TextDecoder();

export const validTag = (t: string): boolean => TAG.test(t) && !t.includes("..");

export const realDeps: ReleaseDeps = {
  async run(cmd, args, opts = {}) {
    const p = new Deno.Command(cmd, {
      args,
      cwd: opts.cwd,
      stdin: opts.stdin ? "piped" : "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    if (opts.stdin) {
      const w = p.stdin.getWriter();
      await w.write(opts.stdin);
      await w.close();
    }
    const out = await p.output();
    if (!out.success) {
      throw new Error(`${cmd} ${args[0] ?? ""} failed (${out.code}): ${dec.decode(out.stderr)}`);
    }
    return out.stdout;
  },
  now: () => new Date(),
};

/** The tag a pointer file (`current`, `previous`) names; undefined when absent or not a tag. */
async function readPointer(root: string, name: string): Promise<string | undefined> {
  try {
    const t = (await Deno.readTextFile(`${root}/${name}`)).trim();
    return validTag(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/** Atomically replace a pointer file (write a temporary file, then rename it over the old one). */
async function setPointer(root: string, name: string, tag: string): Promise<void> {
  const tmp = `${root}/.${name}.${crypto.randomUUID()}`;
  await Deno.writeTextFile(tmp, tag + "\n");
  await Deno.rename(tmp, `${root}/${name}`);
}

/**
 * `<root>/bin/baton`: the stable entry point to put on a PATH. It runs the binary of the tag in
 * `<root>/current` and holds no tag itself, so a switch needs no PATH change (no symlinks, so the
 * script runs with path-scoped permissions).
 */
const WRAPPER = `#!/bin/sh
root=$(cd "$(dirname "$0")/.." && pwd) || exit 1
tag=$(cat "$root/current") || exit 1
exec "$root/releases/$tag/baton" "$@"
`;

async function ensureWrapper(root: string): Promise<void> {
  await Deno.mkdir(`${root}/bin`, { recursive: true });
  const path = `${root}/bin/baton`;
  try {
    if ((await Deno.readTextFile(path)) === WRAPPER) return;
  } catch { /* not there yet */ }
  const tmp = `${root}/bin/.baton.${crypto.randomUUID()}`;
  await Deno.writeTextFile(tmp, WRAPPER, { mode: 0o755 });
  await Deno.rename(tmp, path);
}

/** Build `<tag>` of the git directory `repo` into `<root>/releases/<tag>`. Does not switch. */
export async function install(
  deps: ReleaseDeps,
  root: string,
  repo: string,
  tag: string,
): Promise<string[]> {
  if (!validTag(tag)) throw new Error(`install: "${tag}" is not a plain tag name`);
  const dest = `${root}/releases/${tag}`;
  try {
    await Deno.stat(`${dest}/RELEASE.json`);
    return [`install: ${tag} is already built`];
  } catch { /* not built yet */ }
  const commit = dec.decode(
    await deps.run("git", ["-C", repo, "rev-parse", "--verify", `refs/tags/${tag}^{commit}`]),
  ).trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`install: tag ${tag} is not a commit`);
  await Deno.mkdir(`${root}/releases`, { recursive: true });
  const build = await Deno.makeTempDir({ dir: `${root}/releases`, prefix: `.build-${tag}-` });
  try {
    const tarball = await deps.run("git", ["-C", repo, "archive", "--format=tar", commit]);
    await deps.run("tar", ["-x", "-C", build], { stdin: tarball });
    await Deno.mkdir(`${build}/out`);
    await deps.run(
      "deno",
      ["compile", "--allow-all", "-o", `${build}/out/baton`, "src/cli/main.ts"],
      { cwd: build },
    );
    const record = { tag, commit, built_at: deps.now().toISOString() };
    await Deno.writeTextFile(`${build}/out/RELEASE.json`, JSON.stringify(record) + "\n");
    await Deno.rename(`${build}/out`, dest);
  } finally {
    await Deno.remove(build, { recursive: true }).catch(() => {});
  }
  return [`install: built ${tag} (${commit}) at ${dest}`];
}

/** Make `<tag>` the current release, remembering the one it replaces as `previous`. */
export async function switchTo(
  deps: ReleaseDeps,
  root: string,
  tag: string,
): Promise<string[]> {
  if (!validTag(tag)) throw new Error(`switch: "${tag}" is not a plain tag name`);
  try {
    await Deno.stat(`${root}/releases/${tag}/RELEASE.json`);
  } catch {
    throw new Error(`switch: ${tag} is not built under ${root}/releases (run install first)`);
  }
  await ensureWrapper(root);
  const was = await readPointer(root, "current");
  if (was === tag) return [`switch: ${tag} is already current`];
  if (was !== undefined) await setPointer(root, "previous", was);
  await setPointer(root, "current", tag);
  await Deno.writeTextFile(
    `${root}/history.jsonl`,
    JSON.stringify({ at: deps.now().toISOString(), from: was ?? null, to: tag }) + "\n",
    { append: true },
  );
  return [`switch: current is now ${tag}${was ? ` (was ${was})` : ""}`];
}

/** Go back to the release that was current before the last switch. */
export async function rollback(deps: ReleaseDeps, root: string): Promise<string[]> {
  const prev = await readPointer(root, "previous");
  if (prev === undefined) throw new Error("rollback: there is no previous release");
  return await switchTo(deps, root, prev);
}

export async function status(root: string): Promise<string[]> {
  const cur = await readPointer(root, "current");
  const prev = await readPointer(root, "previous");
  const built: string[] = [];
  try {
    for await (const e of Deno.readDir(`${root}/releases`)) {
      if (e.isDirectory && !e.name.startsWith(".")) built.push(e.name);
    }
  } catch { /* nothing built */ }
  return [
    `current: ${cur ?? "(none)"}${cur && !built.includes(cur) ? " (MISSING: not built)" : ""}`,
    `previous: ${prev ?? "(none)"}`,
    `built: ${built.sort().join(" ") || "(none)"}`,
  ];
}

export const USAGE = `usage: release.ts <command> [args] --root <absolute dir>

commands:
  install <tag> [--repo <git dir>]  build <tag> into <root>/releases/<tag>; does not switch
                                    (--repo defaults to the current directory)
  switch <tag>                      make a built <tag> the current release
  rollback                          go back to the release that was current before the last switch
  status                            show the current, previous and built releases

flags:
  --root <absolute dir>             where the releases live (required by every command)
  --repo <git dir>                  the repository to build from (install only)
  -h, --help                        print this text and exit 0
`;

const COMMANDS = ["install", "switch", "rollback", "status"];

export async function main(args: string[], deps: ReleaseDeps = realDeps): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE.trimEnd());
    return 0;
  }
  const pos: string[] = [];
  const opt: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" || args[i] === "--repo") opt[args[i].slice(2)] = args[++i] ?? "";
    else pos.push(args[i]);
  }
  if (!COMMANDS.includes(pos[0])) {
    console.error(USAGE.trimEnd());
    return 2;
  }
  const root = opt.root;
  if (!root || !root.startsWith("/")) {
    console.error("release: --root <absolute dir> is required");
    return 2;
  }
  try {
    let out: string[];
    switch (pos[0]) {
      case "install":
        if (opt.repo === "") throw new Error("install: --repo needs a git directory");
        out = await install(deps, root, opt.repo ?? ".", pos[1] ?? "");
        break;
      case "switch":
        out = await switchTo(deps, root, pos[1] ?? "");
        break;
      case "rollback":
        out = await rollback(deps, root);
        break;
      case "status":
        out = await status(root);
        break;
      default:
        throw new Error(`release: unknown command "${pos[0]}"`);
    }
    for (const l of out) console.log(l);
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (import.meta.main) Deno.exit(await main(Deno.args));
