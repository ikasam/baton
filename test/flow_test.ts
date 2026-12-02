// Acceptance: a worker task goes hooked -> in_progress -> blocked ->
// in_progress -> closed, driven only through the CLI entry points `next` and
// `done` plus the `task start|unblock` lines that `next` prints (spec §3.3).
// The test is the "agent": it reads the last (machine-readable) line of each
// `next` output and does nothing but what that line says.
import { assert, assertEquals } from "./deps.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { ActionLog } from "../src/log/actions.ts";
import { bd, createIssue, scratchDb, scratchSkipReason, tempDir } from "./scratch_db.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`flow test skipped: ${skip}`);

interface Printed {
  id: string;
  kind: string;
  task: string | null;
  detail: string | null;
  commands: string[];
  accepts: string[];
  done: string | null;
}

Deno.test({
  name: "flow: hooked -> in_progress -> blocked -> in_progress -> closed via next/done only",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    const stateDir = await tempDir(); // L1/L6 files live under .scratch (readable by the test)
    try {
      let tick = 0;
      let ids = 0;
      let lines: string[] = [];
      const errs: string[] = [];
      const ctx: CliContext = {
        out: (l) => lines.push(l),
        err: (l) => errs.push(l),
        env: () => undefined, // nothing comes from the environment: dirs are passed as flags
        clock: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
        newId: () => `a-${++ids}`,
        makeStore: (o) => new BeadsStore(o),
      };
      const dirFlags = ["--beads-dir", db.beadsDir, "--state-dir", stateDir];
      const cli = async (...args: string[]) => {
        lines = [];
        errs.length = 0;
        const code = await run([...args, ...dirFlags], ctx);
        return { code, lines: [...lines], errs: [...errs] };
      };
      const next = async (): Promise<Printed> => {
        const r = await cli("next", "--as", "worker", "--session", "w1");
        assertEquals(r.code, 0, r.errs.join("\n"));
        return JSON.parse(r.lines[r.lines.length - 1]);
      };
      /** Run a printed command line the way the agent would: it starts with `baton`. */
      // The printed line must carry the resolved directories itself (no extra flags added here).
      const exec = async (line: string) => {
        const [bin, ...args] = line.split(" ").map((s) => s.replace(/^'|'$/g, ""));
        assertEquals(bin, "baton");
        assert(args.includes("--state-dir") && args.includes("--beads-dir"), line);
        lines = [];
        errs.length = 0;
        const code = await run(args, ctx);
        return { code, lines: [...lines], errs: [...errs] };
      };
      const status = async (id: string) => (await store.getTask(id))?.state.status;

      const store = new BeadsStore({ beadsDir: db.beadsDir, session: "w1" });
      const t = await createIssue(db, "the task");
      const b = await createIssue(db, "its blocker");
      await bd(db, "update", t, "-s", "hooked", "-a", "w1");
      assertEquals(await status(t), "Hooked");

      // 1. hooked -> RUN task start; `next` is idempotent while it is open
      const a1 = await next();
      assertEquals([a1.kind, a1.task], ["RUN", t]);
      assertEquals(a1.commands.length, 1);
      assert(a1.commands[0].startsWith(`baton task start ${t} --session w1 `), a1.commands[0]);
      assertEquals((await next()).id, a1.id, "a second next must re-print the open action");
      assertEquals((await exec(a1.commands[0])).code, 0);
      assertEquals(await status(t), "InProgress");
      assertEquals((await exec(a1.done!.replace("<value>", "ok"))).code, 0);

      // 2. in_progress -> WORK; the agent reports it is blocked by b
      const a2 = await next();
      assertEquals([a2.kind, a2.task], ["WORK", t]);
      assert(
        (await cli("done", a2.id, "--result", "finished")).code !== 0,
        "unknown result is refused",
      );
      assertEquals(
        (await cli("done", a2.id, "--result", "question")).code,
        2,
        "question is not implemented",
      );
      assertEquals(await status(t), "InProgress", "refused reports change nothing");
      assertEquals((await cli("done", a2.id, "--result", "blocked:t-nope")).code, 1);
      assertEquals((await cli("done", a2.id, "--result", `blocked:${b}`)).code, 0);
      assertEquals(await status(t), "Blocked");

      // 3. blocked with an open blocker -> WAIT on it
      const a3 = await next();
      assertEquals([a3.kind, a3.detail, a3.done], ["WAIT", `task:${b}`, null]);

      // 4. the blocker closes -> RUN task unblock
      await bd(db, "update", b, "-s", "closed");
      const a4 = await next();
      assertEquals([a4.kind, a4.task], ["RUN", t]);
      assert(a4.commands[0].startsWith(`baton task unblock ${t} --session w1 `), a4.commands[0]);
      assertEquals((await exec(a4.commands[0])).code, 0);
      assertEquals(await status(t), "InProgress");
      assertEquals((await exec(a4.done!.replace("<value>", "ok"))).code, 0);

      // 5. in_progress -> WORK -> done closes the task; then nothing is left
      const a5 = await next();
      assertEquals([a5.kind, a5.task], ["WORK", t]);
      assertEquals((await cli("done", a5.id, "--result", "done")).code, 0);
      assertEquals(await status(t), "Closed");
      const a6 = await next();
      // (the worker holds nothing now: spec 3.2 rollover reason 1, not a WAIT)
      assertEquals([a6.kind, a6.detail], ["ROLLOVER", "1"]);

      // L1 holds the whole story, in order, with timestamps from the injected clock
      const log = new ActionLog(`${stateDir}/actions.jsonl`, ctx.clock);
      const acts = [...(await log.actions()).values()];
      assertEquals(acts.map((a) => a.kind), ["RUN", "WORK", "WAIT", "RUN", "WORK", "ROLLOVER"]);
      // the ROLLOVER is still open: the worker has not run its line yet
      assertEquals(acts.map((a) => a.result), [
        "ok",
        "blocked:" + b,
        "none",
        "ok",
        "done",
        undefined,
      ]);
      assert(acts.every((a) => a.issued_at && (a.done_at || a.kind === "ROLLOVER")));
      assert(acts[0].started_at, "the printed command marks the RUN action as started");
    } finally {
      await db.dispose();
      await Deno.remove(stateDir, { recursive: true });
    }
  },
});
