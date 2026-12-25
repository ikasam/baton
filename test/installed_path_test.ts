// bt-2sh.6: a worker that did not find `baton` on PATH ran it from source without `herdr` run
// permission, so its own L4 reading was `unknown`. An installed release names its wrapper in the
// printed lines, and the audit reads such a line as the printed `baton` one.
import { assert, assertEquals } from "./deps.ts";
import { installedWrapper } from "../src/cli/installed.ts";
import { classifyWords, normalizePrinted } from "../src/audit/classify.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness } from "./dispatch_support.ts";

Deno.test("installedWrapper: only a binary under <root>/releases/<tag>/ with a wrapper", () => {
  const exists = (p: string) => p === "/r/bin/baton";
  assertEquals(installedWrapper("/r/releases/pilot-1/baton", exists), "/r/bin/baton");
  assertEquals(installedWrapper("/r/releases/pilot-1/baton", () => false), undefined);
  assertEquals(installedWrapper("/usr/local/bin/deno", exists), undefined);
});

Deno.test("an installed release prints its wrapper's path, quoted when needed", async () => {
  const cases = [["/r/bin/baton", "/r/bin/baton"], ["/a b/bin/baton", "'/a b/bin/baton'"]];
  for (const [path, printed] of cases) {
    const stateDir = await tempDir();
    try {
      const registry = new SessionRegistry(`${stateDir}/sessions.json`);
      const store = new FakeStore();
      const h = harness({
        stateDir,
        beadsDir: "/beads-fake",
        makeStore: (o) => store.forSession(o.session),
        runtime: new FakeRuntime(registry),
      });
      h.ctx.batonPath = path;
      const r = await h.cli("next", "--as", "worker", "--session", "w-1");
      assertEquals(r.code, 0, r.errs.join("\n"));
      const out = r.lines.join("\n");
      assert(out.includes(`${printed} done `) || out.includes(`${printed} worker `), out);
    } finally {
      await Deno.remove(stateDir, { recursive: true });
    }
  }
});

Deno.test("audit: a run line with the wrapper's path equals the printed baton line", () => {
  const run = normalizePrinted("/r/bin/baton worker rollover --session w-1 --reason 1");
  assertEquals(run, normalizePrinted("baton worker rollover --session w-1 --reason 1"));
  assertEquals(classifyWords(run).category, "baton");
});
