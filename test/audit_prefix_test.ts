// fix28: every logical unit of audit records is one append, evidence first, accounting records
// (queued_turn, queued_copy, markers) last. An append that stops at any record boundary must
// converge, on replay, to the same human-turn count as the complete one: no prompt dropped, none
// counted twice.

import { assertEquals } from "./deps.ts";
import { AuditStore, runAudit } from "../src/audit/audit.ts";
import { textHash } from "../src/audit/hash.ts";
import { ActionLog } from "../src/log/actions.ts";
import { tempDir } from "./scratch_db.ts";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const user = (s: number, text: string) =>
  JSON.stringify({
    type: "user",
    timestamp: at(s),
    isSidechain: false,
    message: { role: "user", content: text },
  });
const queued = (s: number, prompt: string) =>
  JSON.stringify({
    type: "attachment",
    timestamp: at(s),
    attachment: { type: "queued_command", prompt, commandMode: "prompt" },
  });

interface Scenario {
  name: string;
  /** A delivery of this text at second 10 is recorded first. */
  delivered?: string;
  /** The transcript lines of the run whose append is truncated. */
  first: string[];
  /** Lines that arrive after the replay (the user-line copy of a queued prompt). */
  later: string[];
  /** The human-turn count every convergence must reach. */
  humans: number;
}

async function rig(sc: Scenario) {
  const dir = await tempDir();
  const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(Date.UTC(2026, 0, 1, 0, 0, 0)));
  if (sc.delivered !== undefined) {
    await log.delivery({
      id: "d-1",
      session: "w1",
      channel: "notify",
      text_hash: await textHash(sc.delivered),
      delivered_at: at(10),
    });
  }
  const transcript = `${dir}/w1.jsonl`;
  const store = new AuditStore(dir);
  const deps = () => ({
    clock: () => new Date(Date.UTC(2026, 0, 1, 1, 0, 0)),
    store,
    sessions: [{ id: "w1", transcript }],
    events: () => log.events(),
    actions: () => log.actions(),
  });
  await Deno.writeTextFile(transcript, sc.first.join("\n") + "\n");
  return { dir, transcript, store, deps };
}

const scenarios: Scenario[] = [
  {
    name: "(a) human queued attachment with its user-line copy in one batch",
    first: [queued(20, "do something else"), user(21, "do something else")],
    later: [],
    humans: 1,
  },
  {
    name: "(b) delivered queued attachment with its user-line copy in one batch",
    delivered: "run baton next",
    first: [queued(11, "run baton next"), user(12, "run baton next")],
    later: [],
    humans: 0,
  },
  {
    name: "(b2) delivered queued attachment alone, its user-line copy in a later run",
    delivered: "run baton next",
    first: [queued(11, "run baton next")],
    later: [user(12, "run baton next")],
    humans: 0,
  },
  {
    name: "(c) standalone human queued prompt, its user-line copy in a later run",
    first: [queued(20, "do something else")],
    later: [user(21, "do something else")],
    humans: 1,
  },
];

for (const sc of scenarios) {
  Deno.test(`runAudit: an append cut at every record boundary converges to one count, ${sc.name} (fix28)`, async () => {
    const ref = await rig(sc);
    const dirs = [ref.dir];
    try {
      await runAudit(ref.deps());
      const lines = (await Deno.readTextFile(ref.store.logPath)).split("\n").filter((l) =>
        l !== ""
      );
      const full = lines.map((l) => JSON.parse(l));
      // the unit is evidence first: no accounting record before a human_turn / delivery_match
      const types = full.map((r) => r.type as string);
      const firstAcct = types.findIndex((t) => t === "queued_turn" || t === "queued_copy");
      const lastEvid = Math.max(
        types.lastIndexOf("human_turn"),
        types.lastIndexOf("delivery_match"),
      );
      if (firstAcct >= 0) {
        assertEquals(lastEvid < firstAcct, true, `evidence before accounting: ${types.join(",")}`);
      }
      // reference: the complete append, then the later lines
      if (sc.later.length > 0) {
        await Deno.writeTextFile(ref.transcript, sc.later.join("\n") + "\n", { append: true });
        await runAudit(ref.deps());
      }
      const expected = (await ref.store.records()).filter((r) => r.type === "human_turn").length;
      assertEquals(expected, sc.humans, "the complete run counts the expected prompts");
      for (let k = 1; k <= lines.length; k++) {
        const t = await rig(sc);
        dirs.push(t.dir);
        await Deno.writeTextFile(t.store.logPath, lines.slice(0, k).join("\n") + "\n");
        // no cursor: the append was cut before the cursor save, the transcript is read again
        await runAudit(t.deps());
        if (sc.later.length > 0) {
          await Deno.writeTextFile(t.transcript, sc.later.join("\n") + "\n", { append: true });
          await runAudit(t.deps());
        }
        // and once more from the start, as a further replay
        await Deno.remove(t.store.cursorPath);
        await runAudit(t.deps());
        const got = (await t.store.records()).filter((r) => r.type === "human_turn").length;
        assertEquals(
          got,
          sc.humans,
          `prefix ${k}/${lines.length} (${types.slice(0, k).join(",")})`,
        );
      }
    } finally {
      for (const d of dirs) await Deno.remove(d, { recursive: true });
    }
  });
}
