// `--audit-from` (bt-rcq.54): a session never audited before starts at a given time.
import { assertEquals } from "./deps.ts";
import { tempDir } from "./scratch_db.ts";
import { AuditStore, runAudit } from "../src/audit/audit.ts";
import { offsetAtTime } from "../src/audit/transcript.ts";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const user = (s: number, text: string) =>
  JSON.stringify({ type: "user", timestamp: at(s), message: { role: "user", content: text } });

async function rig() {
  const dir = await tempDir();
  const transcript = `${dir}/w1.jsonl`;
  await Deno.writeTextFile(
    transcript,
    [user(1, "old one"), user(2, "old two"), user(10, "new one")].join("\n") + "\n",
  );
  const deps = (from?: string) => ({
    clock: () => new Date(Date.UTC(2026, 0, 1, 1, 0, 0)),
    store: new AuditStore(dir),
    sessions: [{ id: "w1", transcript }],
    events: () => Promise.resolve([]),
    actions: () => Promise.resolve(new Map()),
    from,
  });
  return { dir, transcript, deps };
}

Deno.test("audit --audit-from: input before the time is not a human turn; later input is", async () => {
  const r = await rig();
  try {
    const a = await runAudit(r.deps(at(5)));
    assertEquals(a.newHumanTurns, 1);
    // the cursor now exists: a different `from` changes nothing, and nothing counts twice
    const b = await runAudit(r.deps(at(0)));
    assertEquals(b.newHumanTurns, 0);
  } finally {
    await Deno.remove(r.dir, { recursive: true });
  }
});

Deno.test("audit without --audit-from reads from the start (unchanged)", async () => {
  const r = await rig();
  try {
    assertEquals((await runAudit(r.deps())).newHumanTurns, 3);
  } finally {
    await Deno.remove(r.dir, { recursive: true });
  }
});

Deno.test("offsetAtTime: end of file when every line is older; 0 for a missing file", async () => {
  const r = await rig();
  try {
    const size = (await Deno.stat(r.transcript)).size;
    assertEquals(await offsetAtTime(r.transcript, at(99)), size);
    assertEquals(await offsetAtTime(`${r.dir}/none.jsonl`, at(1)), 0);
  } finally {
    await Deno.remove(r.dir, { recursive: true });
  }
});

Deno.test("offsetAtTime: an incomplete trailing line is left for the reader, not split (Codex P2)", async () => {
  const r = await rig();
  try {
    const old = user(1, "old") + "\n";
    const torn = user(10, "new").slice(0, 30);
    await Deno.writeTextFile(r.transcript, old + torn);
    assertEquals(await offsetAtTime(r.transcript, at(5)), new TextEncoder().encode(old).length);
    // a complete last line without a newline still counts
    await Deno.writeTextFile(r.transcript, old + user(10, "new"));
    assertEquals(await offsetAtTime(r.transcript, at(5)), new TextEncoder().encode(old).length);
  } finally {
    await Deno.remove(r.dir, { recursive: true });
  }
});
