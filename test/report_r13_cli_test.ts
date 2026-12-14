// `baton report` passes the dispatch holds recorded in L1 to R13 (bt-rcq.49): without an
// evaluator input R13 is no longer always `unknown` ("dispatch delays not observed").

import { assertEquals } from "./deps.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { tempDir } from "./scratch_db.ts";

interface Row {
  id: string;
  value: string;
  evidence: { heldBack?: Record<string, number>; reasons?: string[] };
}

async function report(dir: string): Promise<Row> {
  const lines: string[] = [];
  const ctx: CliContext = {
    out: (l) => lines.push(l),
    err: () => {},
    env: () => undefined,
    clock: () => new Date(Date.UTC(2030, 0, 1)),
    newId: () => "a-new",
    makeStore: () => {
      throw new Error("no store");
    },
  };
  assertEquals(await run(["report", "--state-dir", dir], ctx), 0);
  const rows = JSON.parse(lines[0]).rows as Row[];
  return rows.find((r) => r.id === "R13")!;
}

const wait = (id: string, detail: string) =>
  JSON.stringify({
    type: "issued",
    id,
    role: "orchestrator",
    session: "o1",
    kind: "WAIT",
    detail,
    commands: [],
    accepts: ["none"],
    input: {},
    issued_at: "2029-12-31T00:00:00.000Z",
  });

Deno.test("report: R13 reads the dispatch holds from L1, with none recorded it passes", async () => {
  const dir = await tempDir();
  try {
    const r = await report(dir);
    assertEquals(r.value, "pass");
    assertEquals(r.evidence.heldBack, {});
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("report: holds for usage and capacity are counted by reason and are not a fail", async () => {
  const dir = await tempDir();
  try {
    await Deno.writeTextFile(
      `${dir}/actions.jsonl`,
      [wait("a-1", "usage_throttled"), wait("a-2", "no_capacity"), wait("a-3", "usage_throttled")]
        .join("\n") + "\n",
    );
    const r = await report(dir);
    assertEquals(r.value, "pass");
    assertEquals(r.evidence.heldBack, { usage_throttled: 2, no_capacity: 1 });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
