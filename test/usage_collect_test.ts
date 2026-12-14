// The usage collector (bt-rcq.48): a usage reading becomes usage.json, which `readUsage` then
// reads as known; an unusable reading writes nothing.

import { assertEquals } from "./deps.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { collectUsage } from "../src/dispatch/usage_collect.ts";
import { readUsage } from "../src/dispatch/usage.ts";
import { tempDir } from "./scratch_db.ts";

const NOW = new Date(Date.UTC(2030, 0, 1, 12, 0, 0));

const reading = (windows: { name: string; percent: unknown }[]) =>
  JSON.stringify({ windows, verdict: "OK" });

Deno.test("collectUsage: session is the five-hour share, the all-models week is the week share", () => {
  const got = collectUsage(
    reading([
      { name: "session", percent: 2 },
      { name: "week (Fable)", percent: 90 },
      { name: "week (all models)", percent: 42 },
    ]),
    NOW,
  );
  assertEquals(got, {
    ok: true,
    usage: { week_share: 0.42, five_hour_share: 0.02, observed_at: NOW.toISOString() },
  });
});

Deno.test("collectUsage: without an all-models week the highest per-model week counts", () => {
  const got = collectUsage(
    reading([
      { name: "session", percent: 10 },
      { name: "week (A)", percent: 30 },
      { name: "week (B)", percent: 55 },
    ]),
    NOW,
  );
  assertEquals(got.ok && got.usage.week_share, 0.55);
});

Deno.test("collectUsage: a reading that cannot give both shares is refused, never guessed", () => {
  const refused = (text: string) => {
    const g = collectUsage(text, NOW);
    assertEquals(g.ok, false, text);
  };
  refused("not json");
  refused("{}");
  refused(reading([{ name: "week (all models)", percent: 10 }])); // no session
  refused(reading([{ name: "session", percent: 10 }])); // no week
  refused(
    reading([
      { name: "session", percent: 10 },
      { name: "session", percent: 20 },
      { name: "week (all models)", percent: 1 },
    ]),
  );
  refused(
    reading([{ name: "session", percent: 101 }, { name: "week (all models)", percent: 1 }]),
  );
  refused(
    reading([{ name: "session", percent: "5" }, { name: "week (all models)", percent: 1 }]),
  );
});

const ctxFor = (files: Record<string, string>, out: string[], err: string[]): CliContext => ({
  out: (l) => out.push(l),
  err: (l) => err.push(l),
  env: () => undefined,
  clock: () => NOW,
  newId: () => "a-new",
  makeStore: () => {
    throw new Error("no store");
  },
  readFile: (p) => {
    if (p in files) return Promise.resolve(files[p]);
    return Promise.reject(new Deno.errors.NotFound(p));
  },
});

Deno.test("baton usage collect writes usage.json that readUsage reads as known", async () => {
  const dir = await tempDir();
  try {
    const out: string[] = [];
    const err: string[] = [];
    const files = {
      "r.json": reading([
        { name: "session", percent: 96 },
        { name: "week (all models)", percent: 91 },
      ]),
    };
    assertEquals(
      await run(
        ["usage", "collect", "--file", "r.json", "--state-dir", dir],
        ctxFor(files, out, err),
      ),
      0,
      err.join("\n"),
    );
    const u = await readUsage(dir, NOW);
    assertEquals(u.known, true);
    if (u.known) {
      assertEquals([u.weekShare, u.fiveHourShare], [0.91, 0.96]);
    }
    // no half-written temporary file is left behind
    const names: string[] = [];
    for await (const e of Deno.readDir(dir)) names.push(e.name);
    assertEquals(names, ["usage.json"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("baton usage collect: an unusable reading or a missing file writes nothing and exits 1", async () => {
  const dir = await tempDir();
  try {
    const err: string[] = [];
    const files = { "bad.json": "{}" };
    for (const f of ["bad.json", "missing.json"]) {
      err.length = 0;
      assertEquals(
        await run(["usage", "collect", "--file", f, "--state-dir", dir], ctxFor(files, [], err)),
        1,
        f,
      );
      assertEquals(err.join("\n").includes("usage"), true, err.join("\n"));
    }
    const names: string[] = [];
    for await (const e of Deno.readDir(dir)) names.push(e.name);
    assertEquals(names, []);
    // an earlier reading is left as it was (it simply goes stale)
    await Deno.writeTextFile(`${dir}/usage.json`, "old");
    await run(
      ["usage", "collect", "--file", "bad.json", "--state-dir", dir],
      ctxFor(files, [], []),
    );
    assertEquals(await Deno.readTextFile(`${dir}/usage.json`), "old");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("baton usage: needs `collect` and --file", async () => {
  const dir = await tempDir();
  try {
    for (const argv of [["usage"], ["usage", "collect"], ["usage", "other", "--file", "r.json"]]) {
      assertEquals(
        await run([...argv, "--state-dir", dir], ctxFor({}, [], [])),
        2,
        argv.join(" "),
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
