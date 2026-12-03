// scripts/release.ts: install a tag outside the repository, switch, roll back. The programs it runs
// (git, tar, deno compile) are replaced by a recorder, so these tests need no git and no network;
// the real build is exercised by hand against a sandbox root (see the pilot runbook).
import { assert, assertEquals, assertRejects } from "./deps.ts";
import {
  install,
  main,
  type ReleaseDeps,
  rollback,
  status,
  switchTo,
  USAGE,
  validTag,
} from "../scripts/release.ts";
import { tempDir } from "./scratch_db.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function fake(opts: { missingTag?: boolean; failCompile?: boolean } = {}) {
  const calls: string[] = [];
  const deps: ReleaseDeps = {
    run(cmd, args, o) {
      calls.push(`${cmd} ${args[0]}${o?.cwd ? ` @cwd` : ""}`);
      if (cmd === "git" && args.includes("rev-parse")) {
        if (opts.missingTag) return Promise.reject(new Error("unknown revision"));
        return Promise.resolve(new TextEncoder().encode(SHA + "\n"));
      }
      if (cmd === "git") return Promise.resolve(new Uint8Array([1, 2, 3])); // the tarball
      if (cmd === "tar") return Promise.resolve(new Uint8Array());
      if (cmd === "deno") {
        if (opts.failCompile) return Promise.reject(new Error("compile failed"));
        const out = args[args.indexOf("-o") + 1];
        return Deno.writeTextFile(out, "#!/bin/sh\n").then(() => new Uint8Array());
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    },
    now: () => new Date("2026-12-02T10:00:00.000Z"),
  };
  return { deps, calls };
}

Deno.test("release: a tag name is a plain name", () => {
  for (const ok of ["v0.1.0", "pilot-1", "r2026.12.02"]) assert(validTag(ok), ok);
  for (const bad of ["", "-x", "a b", "a/b", "../x", "a..b", "$(x)", "x".repeat(65)]) {
    assert(!validTag(bad), bad);
  }
});

Deno.test("release: install builds from the tag into releases/<tag> and does not switch", async () => {
  const root = await tempDir();
  try {
    const { deps, calls } = fake();
    const out = await install(deps, root, "/the/repo", "v1");
    assert(out[0].includes(SHA), out[0]);
    assertEquals(calls, ["git -C", "git -C", "tar -x", "deno compile @cwd"]);
    const rec = JSON.parse(await Deno.readTextFile(`${root}/releases/v1/RELEASE.json`));
    assertEquals(rec, { tag: "v1", commit: SHA, built_at: "2026-12-02T10:00:00.000Z" });
    assert((await Deno.stat(`${root}/releases/v1/baton`)).isFile);
    assertEquals((await status(root))[0], "current: (none)");
    // a second install of the same tag builds nothing
    calls.length = 0;
    assertEquals((await install(deps, root, "/the/repo", "v1"))[0], "install: v1 is already built");
    assertEquals(calls, []);
    // no build directory is left behind
    const left = [];
    for await (const e of Deno.readDir(`${root}/releases`)) left.push(e.name);
    assertEquals(left, ["v1"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("release: an unknown tag or a failed build leaves nothing installed", async () => {
  const root = await tempDir();
  try {
    await assertRejects(() => install(fake({ missingTag: true }).deps, root, "/r", "v9"));
    await assertRejects(() => install(fake({ failCompile: true }).deps, root, "/r", "v1"));
    await assertRejects(() => install(fake().deps, root, "/r", "../evil"), Error, "plain tag");
    const left = [];
    try {
      for await (const e of Deno.readDir(`${root}/releases`)) left.push(e.name);
    } catch { /* never created */ }
    assertEquals(left, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("release: switch needs a built tag, keeps the previous one and rollback returns to it", async () => {
  const root = await tempDir();
  try {
    const { deps } = fake();
    await assertRejects(() => switchTo(deps, root, "v1"), Error, "not built");
    await install(deps, root, "/r", "v1");
    await install(deps, root, "/r", "v2");
    assertEquals((await switchTo(deps, root, "v1"))[0], "switch: current is now v1");
    assertEquals((await Deno.readTextFile(`${root}/current`)).trim(), "v1");
    // the one entry to put on a PATH runs whatever `current` names, and is executable
    const wrapper = await Deno.readTextFile(`${root}/bin/baton`);
    assert(wrapper.includes('cat "$root/current"') && wrapper.includes("exec "), wrapper);
    assertEquals((await Deno.stat(`${root}/bin/baton`)).mode! & 0o111, 0o111);
    await assertRejects(() => rollback(deps, root), Error, "no previous");
    assertEquals((await switchTo(deps, root, "v2"))[0], "switch: current is now v2 (was v1)");
    assertEquals((await switchTo(deps, root, "v2"))[0], "switch: v2 is already current");
    assertEquals((await Deno.readTextFile(`${root}/previous`)).trim(), "v1");
    assertEquals((await rollback(deps, root))[0], "switch: current is now v1 (was v2)");
    assertEquals(await status(root), ["current: v1", "previous: v2", "built: v1 v2"]);
    // a current release whose directory is gone does not look healthy
    await Deno.remove(`${root}/releases/v1`, { recursive: true });
    assertEquals((await status(root))[0], "current: v1 (MISSING: not built)");
    const history = (await Deno.readTextFile(`${root}/history.jsonl`)).trim().split("\n")
      .map((l) => JSON.parse(l));
    assertEquals(history.map((h) => [h.from, h.to]), [
      [null, "v1"],
      ["v1", "v2"],
      ["v2", "v1"],
    ]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("release: main refuses a relative or missing root and an unknown command", async () => {
  const { deps } = fake();
  const quiet = console.error;
  console.error = () => {};
  try {
    assertEquals(await main(["status"], deps), 2);
    assertEquals(await main(["status", "--root", "rel/dir"], deps), 2);
    assertEquals(await main(["frobnicate", "--root", "/x"], deps), 2);
    assertEquals(await main(["switch", "v1", "--root", "/nonexistent-baton-root"], deps), 1);
  } finally {
    console.error = quiet;
  }
});

Deno.test("release: --help prints the usage on stdout and exits 0", async () => {
  const { deps, calls } = fake();
  const out: string[] = [];
  const log = console.log;
  console.log = (s: string) => out.push(s);
  try {
    for (const argv of [["--help"], ["-h"], ["status", "--help"], ["--help", "bogus"]]) {
      out.length = 0;
      assertEquals(await main(argv, deps), 0);
      assertEquals(out.join("\n"), USAGE.trimEnd());
    }
  } finally {
    console.log = log;
  }
  for (const c of ["install", "switch", "rollback", "status", "--root", "--repo"]) {
    assert(USAGE.includes(c), `usage mentions ${c}`);
  }
  assertEquals(calls, []);
});

Deno.test("release: a missing or unknown command prints the same usage on stderr and exits 2", async () => {
  const { deps, calls } = fake();
  const err: string[] = [];
  const quiet = console.error;
  console.error = (s: string) => err.push(s);
  try {
    for (const argv of [[], ["--root", "/x"], ["frobnicate", "--root", "/x"], ["frobnicate"]]) {
      err.length = 0;
      assertEquals(await main(argv, deps), 2);
      assertEquals(err.join("\n"), USAGE.trimEnd());
    }
  } finally {
    console.error = quiet;
  }
  assertEquals(calls, []);
});
