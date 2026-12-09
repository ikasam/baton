// L3 gap of the pilot acceptance (bt-rcq.18): `baton report` reads the user-authored L3 events from
// the beads events journal when the user's actor is named (`--user-actor`), so R2, R3 and R15 are
// no longer unknown for want of a hand-made `--l3-events` file.

import { assert, assertEquals } from "./deps.ts";
import { tempDir } from "./scratch_db.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { userEventsOf } from "../src/report/l3_journal.ts";
import type { BdRunner } from "../src/store/beads.ts";

const row = (seq: number, op: string, issue: string, actor: string) =>
  JSON.stringify({
    seq,
    ts: `2026-12-0${seq}T00:00:00Z`,
    op,
    issue_id: issue,
    actor,
    issue: { id: issue },
  });

Deno.test("l3 journal: only the named user's rows become events", () => {
  const text = [
    row(1, "create", "bt-1", "orchestrator"),
    row(2, "close", "bt-5cn", "user-a"),
    "",
    row(3, "comment", "bt-2", "baton-rebuild"),
    row(4, "comment", "bt-8zr", "user-a"),
  ].join("\n");
  assertEquals(userEventsOf(text, ["user-a"]), [
    { id: "journal-2", at: "2026-12-02T00:00:00Z", kind: "close", task: "bt-5cn" },
    { id: "journal-4", at: "2026-12-04T00:00:00Z", kind: "comment", task: "bt-8zr" },
  ]);
  // nobody named: nothing is claimed
  assertEquals(userEventsOf(text, []), []);
  const throws = (t: string, who: string[]) => {
    try {
      userEventsOf(t, who);
    } catch {
      return true;
    }
    return false;
  };
  // a damaged line is an error, never silently skipped
  assert(throws(`${row(1, "close", "bt-1", "user-a")}\nnot json`, ["user-a"]));
  // a mistyped actor (none of its rows in the journal) is not "zero events": not observed
  assert(throws(text, ["usr"]));
  // a row of the named actor that cannot be read makes the whole set not observed
  assert(throws(JSON.stringify({ seq: 5, ts: "2026-12-05T00:00:00Z", op: "x", actor: "user-a" }), [
    "user-a",
  ]));
  // a `create` is not an intervention; the actor still counts as seen
  assertEquals(userEventsOf(row(1, "create", "bt-9", "user-a"), ["user-a"]), []);
});

function ctxWith(runner: BdRunner, err: string[], out: string[]): CliContext {
  return {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: () => undefined,
    clock: () => new Date(Date.UTC(2030, 0, 1)),
    newId: () => "x",
    makeStore: () => {
      throw new Error("no store");
    },
    bdRunner: runner,
  } as CliContext;
}

const reportOf = (out: string[]) => JSON.parse(out[0]).rows as { id: string; evidence?: unknown }[];

const args = (dir: string, ...more: string[]) => [
  "report",
  "--state-dir",
  dir,
  "--beads-dir",
  "/beads-fake",
  ...more,
];

Deno.test("report --user-actor: the live DB's user events are observed and counted (R3 shows them)", async () => {
  const dir = await tempDir();
  const out: string[] = [];
  const err: string[] = [];
  const runner: BdRunner = (a) => {
    if (a[0] === "events") {
      return Promise.resolve({
        code: 0,
        stdout: [row(2, "close", "bt-5cn", "user-a"), row(3, "close", "bt-x", "orchestrator")]
          .join("\n"),
        stderr: "",
      });
    }
    return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
  };
  try {
    const code = await run(args(dir, "--user-actor", "user-a"), ctxWith(runner, err, out));
    assertEquals(code, 0, err.join("\n"));
    const r3 = reportOf(out).find((r) => r.id === "R3")!;
    assertEquals((r3.evidence as { l3Events?: number }).l3Events, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("report --user-actor: an unreadable journal warns and leaves the L3 events not observed", async () => {
  const dir = await tempDir();
  const out: string[] = [];
  const err: string[] = [];
  const runner: BdRunner = (a) =>
    Promise.resolve(
      a[0] === "events"
        ? { code: 1, stdout: "", stderr: "no journal" }
        : { code: 0, stdout: "[]", stderr: "" },
    );
  try {
    const code = await run(args(dir, "--user-actor", "user-a"), ctxWith(runner, err, out));
    assertEquals(code, 0);
    assert(err.some((l) => l.includes("not observed")), err.join("\n"));
    const r3 = reportOf(out).find((r) => r.id === "R3")!;
    assertEquals((r3.evidence as { l3Events?: number }).l3Events, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("report --user-actor without --beads-dir is a usage error", async () => {
  const dir = await tempDir();
  const err: string[] = [];
  try {
    const code = await run(
      ["report", "--state-dir", dir, "--user-actor", "user-a"],
      ctxWith(() => Promise.resolve({ code: 0, stdout: "", stderr: "" }), err, []),
    );
    assert(code !== 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("report: --l3-events with --user-actor, and an empty actor name, are usage errors", async () => {
  const dir = await tempDir();
  try {
    const ok = () => Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
    for (
      const more of [["--l3-events", "/x.json", "--user-actor", "user-a"], ["--user-actor", ""]]
    ) {
      const err: string[] = [];
      const code = await run(args(dir, ...more), ctxWith(ok, err, []));
      assert(code !== 0, more.join(" "));
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
