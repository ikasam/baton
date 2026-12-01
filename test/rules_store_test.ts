import { assert, assertEquals, assertRejects } from "./deps.ts";
import { type RuleInput, RuleStore } from "../src/rules/store.ts";
import { ActionLog } from "../src/log/actions.ts";
import { lookupLogged } from "../src/rules/lookup.ts";
import { ruleKey } from "../src/rules/key.ts";
import { tempDir } from "./scratch_db.ts";

const tick = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function clock() {
  let t = Date.parse("2026-12-01T00:00:00.000Z");
  return () => new Date(t += 60_000);
}

const input = (key: string, extra: Partial<RuleInput> = {}): RuleInput => ({
  key,
  key_text: `text-${key}`,
  kind: "tool_approval",
  condition: "c",
  scope: "s",
  exceptions: "none",
  outcome: "approve",
  source: "gate",
  ...extra,
});

async function setup() {
  const dir = await tempDir();
  const path = `${dir}/rules.json`;
  const store = new RuleStore(path, {
    now: clock(),
    lock: { sleep: () => tick(1), polls: 2000 },
  });
  return { dir, path, store };
}

Deno.test("rules: missing file is the empty store; lookup is an exact match on the active rule", async () => {
  const { dir, store } = await setup();
  try {
    assertEquals(await store.lookup("k1"), undefined);
    const r = await store.addRule(input("k1"), "act-1");
    assertEquals([r.id, r.status, r.created_by], ["rule:act-1", "active", "act-1"]);
    assertEquals((await store.lookup("k1"))?.id, "rule:act-1");
    assertEquals(await store.lookup("k1x"), undefined, "no prefix / fuzzy match");
    assertEquals(await store.lookup("K1"), undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("rules: a writer without a RULE_REVIEW action id is refused and writes nothing", async () => {
  const { dir, path, store } = await setup();
  try {
    await assertRejects(() => store.addRule(input("k1"), ""), Error, "RULE_REVIEW");
    await assertRejects(() => store.addRule(input("k1"), "  "), Error, "RULE_REVIEW");
    await assertRejects(() => store.supersede("rule:x", ""), Error, "RULE_REVIEW");
    await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
    await assertRejects(() => Deno.stat(`${path}.lock`), Deno.errors.NotFound);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("rules: addRule and supersede are idempotent per action id", async () => {
  const { dir, path, store } = await setup();
  try {
    const a = await store.addRule(input("k1"), "act-1");
    const before = await Deno.readTextFile(path);
    const again = await store.addRule(input("k1"), "act-1");
    assertEquals(again, a);
    assertEquals(await Deno.readTextFile(path), before, "a retry writes nothing");
    assertEquals((await store.list()).length, 1);

    const s = await store.supersede(a.id, "act-2");
    assertEquals([s.status, s.superseded_by], ["superseded", "act-2"]);
    const afterSup = await Deno.readTextFile(path);
    await store.supersede(a.id, "act-2");
    assertEquals(await Deno.readTextFile(path), afterSup);
    await assertRejects(() => store.supersede(a.id, "act-3"), Error, "already superseded");
    assertEquals(await store.lookup("k1"), undefined, "a superseded rule is not looked up");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("rules: one active rule per key; replacing needs `supersedes` and is one atomic write", async () => {
  const { dir, store } = await setup();
  try {
    const a = await store.addRule(input("k1"), "act-1");
    await assertRejects(() => store.addRule(input("k1"), "act-2"), Error, "supersede");
    await assertRejects(
      () => store.addRule(input("k2", { supersedes: a.id }), "act-3"),
      Error,
      "different key",
    );
    const b = await store.addRule(input("k1", { supersedes: a.id, outcome: "reject" }), "act-4");
    assertEquals((await store.lookup("k1"))?.id, b.id);
    const all = await store.list();
    assertEquals(all.map((r) => r.status), ["superseded", "active"]);
    assertEquals(b.supersedes, a.id);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("rules: a malformed file makes lookup throw, never an empty store", async () => {
  const { dir, path, store } = await setup();
  try {
    for (
      const bad of [
        "{not json",
        "[]",
        '{"version":2,"rules":[]}',
        '{"version":1}',
        '{"version":1,"rules":[{"id":"r"}]}',
      ]
    ) {
      await Deno.writeTextFile(path, bad);
      await assertRejects(() => store.lookup("k1"), Error, "unrecognised rule store");
      await assertRejects(() => store.addRule(input("k1"), "act-1"), Error, "unrecognised");
      assertEquals(await Deno.readTextFile(path), bad, "a bad file is left untouched");
    }
    const ok = new RuleStore(path, { now: clock() });
    await Deno.writeTextFile(path, "");
    await assertRejects(() => ok.lookup("k"), Error, "unrecognised rule store");
    // two active rules for one key is corruption too
    const dup = (id: string) => ({
      ...input("k1"),
      id,
      status: "active",
      created_by: id,
      created_at: "2026-12-01T00:00:00.000Z",
    });
    await Deno.writeTextFile(
      path,
      JSON.stringify({ version: 1, rules: [dup("a"), dup("b")] }),
    );
    await assertRejects(() => ok.lookup("k1"), Error, "two active rules");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("rules: two concurrent writers lose neither rule (lock contention)", async () => {
  const { dir, path } = await setup();
  try {
    const mk = (pid: number) =>
      new RuleStore(path, {
        now: clock(),
        lock: { pid, sleep: () => tick(1), polls: 5000, isAlive: () => true },
      });
    const a = mk(1);
    const b = mk(2);
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < 6; i++) {
      jobs.push((i % 2 ? a : b).addRule(input(`k${i}`), `act-${i}`));
    }
    await Promise.all(jobs);
    assertEquals((await a.list()).map((r) => r.key).sort(), ["k0", "k1", "k2", "k3", "k4", "k5"]);
    // the same key from two writers: exactly one wins, the other is refused
    const same = await Promise.allSettled([
      a.addRule(input("dup"), "act-a"),
      b.addRule(input("dup"), "act-b"),
    ]);
    assertEquals(same.map((s) => s.status).sort(), ["fulfilled", "rejected"]);
    assertEquals((await a.list()).filter((r) => r.key === "dup").length, 1);
    await assertRejects(() => Deno.stat(`${path}.lock`), Deno.errors.NotFound, "", "lock released");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("rules: rulesAsOf excludes the judgment's own review rule and what it retired", async () => {
  const { dir, path } = await setup();
  try {
    const times = [
      "2026-12-01T01:00:00.000Z",
      "2026-12-01T02:00:00.000Z",
      "2026-12-01T03:00:00.000Z",
    ];
    let i = 0;
    const store = new RuleStore(path, { now: () => new Date(times[i++]) });
    const old = await store.addRule(input("k1"), "rev-old"); // 01:00
    const repl = await store.addRule(input("k1", { supersedes: old.id }), "rev-judge"); // 02:00
    await store.addRule(input("k2"), "rev-later"); // 03:00

    const keys = async (t: string, ex?: string) =>
      (await store.rulesAsOf(t, ex)).map((r) => r.id).sort();
    assertEquals(await keys("2026-12-01T00:30:00.000Z"), []);
    assertEquals(await keys("2026-12-01T01:30:00.000Z"), [old.id]);
    // after the replacement: old retired, replacement active
    assertEquals(await keys("2026-12-01T02:30:00.000Z"), [repl.id]);
    // excluding the judgment's own review: its rule is gone and what it retired is back
    assertEquals(await keys("2026-12-01T02:30:00.000Z", "rev-judge"), [old.id]);
    assertEquals(await keys("2026-12-01T04:00:00.000Z", "rev-judge"), ["rule:rev-later", old.id]);
    assertEquals(await keys("2026-12-01T04:00:00.000Z"), [repl.id, "rule:rev-later"].sort());
    await assertRejects(() => store.rulesAsOf("nope"), Error, "bad time");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("precedent: lookupLogged appends the event on a hit and on a miss", async () => {
  const { dir, store } = await setup();
  try {
    const log = new ActionLog(`${dir}/actions.jsonl`, clock());
    const scene = { tool: "Bash", cmd: "ls" };
    const miss = await lookupLogged(store, log, {
      session: "o1",
      action: "a1",
      kindName: "tool_approval",
      scene,
    });
    assertEquals(miss.hit, false);
    const { key, key_text } = await ruleKey("tool_approval", scene);
    await store.addRule(input(key, { key_text }), "rev-1");
    const hit = await lookupLogged(store, log, {
      session: "o1",
      action: null,
      kindName: "tool_approval",
      scene: { cmd: "ls", tool: "Bash" },
    });
    assert(hit.hit);
    assertEquals(hit.rule?.id, "rule:rev-1");
    const ev = (await log.events()).filter((e) => e.type === "precedent");
    assertEquals(ev.length, 2);
    assertEquals(
      ev.map((e) => e.type === "precedent" && [e.hit, e.action, e.rule, e.key, e.kind]),
      [
        [false, "a1", undefined, key, "tool_approval"],
        [true, null, "rule:rev-1", key, "tool_approval"],
      ],
    );
    // a malformed store logs nothing and throws
    await Deno.writeTextFile(`${dir}/rules.json`, "garbage");
    await assertRejects(
      () => lookupLogged(store, log, { session: "o1", action: null, kindName: "x", scene: {} }),
      Error,
      "unrecognised",
    );
    assertEquals((await log.events()).filter((e) => e.type === "precedent").length, 2);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
