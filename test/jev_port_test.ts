import { assert, assertEquals } from "./deps.ts";
import {
  decideWithJev,
  type JevAnswer,
  type JevConfig,
  type JevPort,
  loadJevConfig,
  MAX_FACT_LENGTH,
  parseJevConfig,
  unavailableJevPort,
} from "../src/classify/jev.ts";
import { ActionLog, type JevEvent } from "../src/log/actions.ts";
import { KIND_TABLE } from "../src/rules/kinds.ts";
import { tempDir } from "./scratch_db.ts";

const good = {
  enabled: true,
  profile: "personal",
  kinds: { receive_classification: { lower: 0.2, upper: 0.8 } },
};

// path prefixes are assembled so this file carries no literal local path
const USERS = ["", "Users", ""].join("/");
const HOME = ["", "home", ""].join("/");

// ---- config -----------------------------------------------------------------------

Deno.test("config: off by default, malformed or wrongly typed => off", () => {
  const offs: unknown[] = [
    undefined,
    null,
    [],
    "x",
    {},
    { enabled: false, kinds: {} },
    { enabled: "true", kinds: {} },
    { enabled: 1, kinds: {} },
    { enabled: true },
    { enabled: true, kinds: [] },
    { enabled: true, kinds: "x" },
    { enabled: true, profile: "other", kinds: {} },
    { enabled: true, profile: 3, kinds: {} },
    { enabled: true, workApproved: "yes", kinds: {} },
  ];
  for (const o of offs) assertEquals(parseJevConfig(o).on, false, JSON.stringify(o));
  assertEquals(parseJevConfig(good).on, true);
  // a missing profile is personal
  assertEquals(parseJevConfig({ enabled: true, kinds: {} }).on, true);
});

Deno.test("config: the work profile is off unless workApproved is true", () => {
  const w = { enabled: true, profile: "work", kinds: {} };
  assertEquals(parseJevConfig(w).on, false);
  assertEquals(parseJevConfig({ ...w, workApproved: false }).on, false);
  assertEquals(parseJevConfig({ ...w, workApproved: "true" }).on, false);
  assertEquals(parseJevConfig({ ...w, workApproved: true }).on, true);
});

Deno.test("config: thresholds validated; an invalid entry disables that kind only", () => {
  const c = parseJevConfig({
    enabled: true,
    kinds: {
      ok: { lower: 0, upper: 1 },
      ok2: { lower: 0.1, upper: 0.9 },
      equal: { lower: 0.5, upper: 0.5 },
      inverted: { lower: 0.9, upper: 0.1 },
      negative: { lower: -0.1, upper: 0.5 },
      big: { lower: 0.5, upper: 1.5 },
      str: { lower: "0.1", upper: 0.5 },
      missing: { lower: 0.1 },
      nul: null,
      nan: { lower: null, upper: 0.5 },
    },
  });
  assertEquals(c.on, true);
  assertEquals(Object.keys(c.kinds).sort(), ["ok", "ok2"]);
});

Deno.test("config file: missing and malformed files are off; a good file is read", async () => {
  const dir = await tempDir();
  try {
    assertEquals((await loadJevConfig(dir)).on, false);
    await Deno.writeTextFile(`${dir}/jev.json`, "{not json");
    assertEquals((await loadJevConfig(dir)).on, false);
    await Deno.writeTextFile(`${dir}/jev.json`, JSON.stringify(good));
    const c = await loadJevConfig(dir);
    assertEquals(c.on, true);
    assertEquals(c.kinds.receive_classification, { lower: 0.2, upper: 0.8 });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- decide ------------------------------------------------------------------------

interface Rig {
  log: ActionLog;
  calls: { kind: string; facts: Record<string, string> }[];
  port: (a: JevAnswer | Error) => JevPort;
  events(): Promise<JevEvent[]>;
  clean(): Promise<void>;
}

async function rig(): Promise<Rig> {
  const dir = await tempDir();
  const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(0));
  const calls: Rig["calls"] = [];
  return {
    log,
    calls,
    port: (a) => ({
      classify: (req) => {
        calls.push(req);
        return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
      },
    }),
    events: async () => (await log.events()).filter((e): e is JevEvent => e.type === "jev"),
    clean: () => Deno.remove(dir, { recursive: true }),
  };
}

const cfg = (kinds: JevConfig["kinds"]): JevConfig => ({ on: true, kinds });
const T = { lower: 0.2, upper: 0.8 };
const req = (kind = "receive_classification", facts: Record<string, string> = { a: "b" }) => ({
  kind,
  facts,
  key: "k1",
});

Deno.test("threshold edges: == upper yes, == lower no, between and outside", async () => {
  const r = await rig();
  try {
    const run = async (score: number) =>
      (await decideWithJev(
        {
          config: cfg({ receive_classification: T }),
          port: r.port({ score }),
          log: r.log,
          session: "s",
        },
        req(),
      )).verdict;
    assertEquals(await run(0.8), "yes");
    assertEquals(await run(1), "yes");
    assertEquals(await run(0.2), "no");
    assertEquals(await run(0), "no");
    assertEquals(await run(0.5), "pass");
    assertEquals(await run(0.79), "pass");
    assertEquals(await run(0.21), "pass");
    const evs = await r.events();
    assertEquals(evs.length, 7);
    assertEquals(evs[0].verdict, "yes");
    assertEquals(evs[0].score, 0.8);
    assertEquals(evs[0].thresholds, T);
    assertEquals(evs[0].session, "s");
    assertEquals(evs[0].kind, "receive_classification");
    assertEquals(evs[0].key, "k1");
    assert(/^[0-9a-f]{64}$/.test(evs[0].facts_hash));
  } finally {
    await r.clean();
  }
});

Deno.test("a bad score from the port (NaN, out of range, not a number) is a pass", async () => {
  const r = await rig();
  try {
    for (const score of [NaN, 2, -1, "0.9" as unknown as number]) {
      const d = await decideWithJev(
        {
          config: cfg({ receive_classification: T }),
          port: r.port({ score }),
          log: r.log,
          session: "s",
        },
        req(),
      );
      assertEquals(d.verdict, "pass");
    }
  } finally {
    await r.clean();
  }
});

Deno.test("only LowRisk kinds reach the port, even with Jev on and thresholds set for others", async () => {
  const r = await rig();
  try {
    const names = [...Object.keys(KIND_TABLE), "some_new_kind", "__proto__", "toString", ""];
    const kinds: Record<string, typeof T> = {};
    for (const n of names) Object.defineProperty(kinds, n, { value: T, enumerable: true });
    const config = cfg(kinds);
    for (const n of names) {
      const d = await decideWithJev(
        { config, port: r.port({ score: 0.99 }), log: r.log, session: "s" },
        req(n),
      );
      const lowRisk = n === "receive_classification" || n === "screen_state_label";
      assertEquals(d.verdict, lowRisk ? "yes" : "off", n);
    }
    // exactly the two LowRisk kinds were asked; nobody else
    assertEquals(r.calls.map((c) => c.kind).sort(), [
      "receive_classification",
      "screen_state_label",
    ]);
    assertEquals((await r.events()).length, 2);
  } finally {
    await r.clean();
  }
});

Deno.test("Jev off, wrong profile or no thresholds for the kind: port never called, nothing recorded", async () => {
  const r = await rig();
  try {
    const off = await decideWithJev(
      { config: parseJevConfig(undefined), port: r.port({ score: 1 }), log: r.log, session: "s" },
      req(),
    );
    assertEquals(off.verdict, "off");
    const work = await decideWithJev(
      {
        config: parseJevConfig({ enabled: true, profile: "work", kinds: good.kinds }),
        port: r.port({ score: 1 }),
        log: r.log,
        session: "s",
      },
      req(),
    );
    assertEquals(work.verdict, "off");
    const none = await decideWithJev(
      { config: cfg({}), port: r.port({ score: 1 }), log: r.log, session: "s" },
      req(),
    );
    assertEquals(none.verdict, "off");
    assertEquals(r.calls.length, 0);
    assertEquals((await r.events()).length, 0);
  } finally {
    await r.clean();
  }
});

Deno.test("a port exception or `unavailable` is a pass, and is logged", async () => {
  const r = await rig();
  try {
    const config = cfg({ receive_classification: T });
    const boom = await decideWithJev(
      { config, port: r.port(new Error("boom")), log: r.log, session: "s" },
      req(),
    );
    assertEquals(boom.verdict, "pass");
    const un = await decideWithJev(
      { config, port: r.port({ unavailable: "down" }), log: r.log, session: "s" },
      req(),
    );
    assertEquals(un.verdict, "pass");
    const dflt = await decideWithJev(
      { config, port: unavailableJevPort, log: r.log, session: "s" },
      req(),
    );
    assertEquals(dflt.verdict, "pass");
    const evs = await r.events();
    assertEquals(evs.map((e) => e.verdict), ["pass", "unavailable", "unavailable"]);
    assert(evs[0].note?.includes("boom"));
    assertEquals(evs[1].note, "down");
    assertEquals(evs[0].score, undefined);
  } finally {
    await r.clean();
  }
});

Deno.test("a port that never answers is bounded: verdict unavailable, logged, a late answer ignored", async () => {
  const r = await rig();
  // Fake timers (no new dependency): a timer of 500 ms or more is captured and fired by hand;
  // shorter ones (file-lock polls) stay real.
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 1_000_000;
  const time = {
    /** Fire the captured timer(s) that are due after `ms` have passed since they were set. */
    tickAsync: async (ms: number) => {
      for (const [id, t] of [...timers]) {
        t.ms -= ms;
        if (t.ms <= 0) {
          timers.delete(id);
          t.fn();
        }
      }
      for (let i = 0; i < 20; i++) await new Promise<void>((res) => realSet(res, 0));
    },
    restore: () => {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    },
  };
  /** Wait until the code under test has armed its (captured) timeout. */
  const armed = async () => {
    for (let i = 0; i < 200 && timers.size === 0; i++) {
      await new Promise<void>((res) => realSet(res, 1));
    }
    assert(timers.size > 0, "the bound was never armed");
  };
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (typeof ms === "number" && ms >= 500) {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    }
    return realSet(fn, ms);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: number) => {
    if (id !== undefined && timers.delete(id)) return;
    realClear(id);
  }) as typeof clearTimeout;
  try {
    const config = cfg({ receive_classification: T });
    let late!: (a: JevAnswer) => void;
    let calls = 0;
    const hang: JevPort = {
      classify: () => {
        calls++;
        return new Promise<JevAnswer>((resolve) => {
          late = resolve;
        });
      },
    };
    let settled: string | undefined;
    const p = decideWithJev(
      { config, port: hang, log: r.log, session: "s", timeoutMs: 500 },
      req(),
    ).then((d) => {
      settled = d.verdict;
      return d;
    });
    await armed();
    await time.tickAsync(499);
    assertEquals(settled, undefined, "still waiting before the bound");
    await time.tickAsync(1);
    const d = await p;
    assertEquals([d.verdict, calls], ["pass", 1]);
    const evs = await r.events();
    assertEquals(evs.length, 1);
    assertEquals(evs[0].verdict, "unavailable");
    assert(evs[0].note?.includes("timed out after 500 ms"), evs[0].note);
    // the late answer changes nothing and records nothing
    late({ score: 0.99 });
    await time.tickAsync(10);
    assertEquals((await r.events()).length, 1);
    // the default bound is 2000 ms
    let defaultSettled = false;
    const p2 = decideWithJev({ config, port: hang, log: r.log, session: "s" }, req()).then((x) => {
      defaultSettled = true;
      return x;
    });
    await armed();
    await time.tickAsync(1999);
    assertEquals(defaultSettled, false);
    await time.tickAsync(1);
    assertEquals((await p2).verdict, "pass");
  } finally {
    time.restore();
    await r.clean();
  }
});

Deno.test("facts with a secret or a local path are refused: nothing reaches the port", async () => {
  const r = await rig();
  try {
    const config = cfg({ receive_classification: T });
    const bads = [
      `see ${USERS}someone/x`,
      `cd ${HOME}x`,
      "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "key sk-abcdefghijklmnopqrstuvwxyz",
      "password=hunter2hunter2",
      "x".repeat(10) + "AbCdEfGhIj".repeat(5),
    ];
    for (const b of bads) {
      const d = await decideWithJev(
        { config, port: r.port({ score: 1 }), log: r.log, session: "s" },
        req("receive_classification", { note: b }),
      );
      assertEquals(d.verdict, "pass", b);
    }
    // a bad fact NAME is refused too
    const d = await decideWithJev(
      { config, port: r.port({ score: 1 }), log: r.log, session: "s" },
      req("receive_classification", { [`${USERS}x`]: "v" }),
    );
    assertEquals(d.verdict, "pass");
    assertEquals(r.calls.length, 0);
    const evs = await r.events();
    assertEquals(evs.length, bads.length + 1);
    assert(evs.every((e) => e.verdict === "pass" && e.note?.startsWith("facts refused")));
  } finally {
    await r.clean();
  }
});

Deno.test("facts are capped before the port sees them; too many facts are refused", async () => {
  const r = await rig();
  try {
    const config = cfg({ receive_classification: T });
    await decideWithJev(
      { config, port: r.port({ score: 0.5 }), log: r.log, session: "s" },
      req("receive_classification", { long: "word ".repeat(200) }),
    );
    assertEquals(r.calls.length, 1);
    assertEquals(r.calls[0].facts.long.length, MAX_FACT_LENGTH);
    const many: Record<string, string> = {};
    for (let i = 0; i < 17; i++) many[`f${i}`] = "v";
    await decideWithJev(
      { config, port: r.port({ score: 0.5 }), log: r.log, session: "s" },
      req("receive_classification", many),
    );
    assertEquals(r.calls.length, 1);
  } finally {
    await r.clean();
  }
});
