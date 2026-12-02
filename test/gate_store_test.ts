// The gate store against a scratch beads DB (real bd), plus the pure read side. The real-bd tests
// skip with a message when bd or BATON_TEST_BEADS_ROOT is not available.

import { assert, assertEquals } from "./deps.ts";
import { GateStore, toGateView } from "../src/gate/store.ts";
import { type BdRunner, defaultRunner } from "../src/store/beads.ts";
import type { BeadsIssue } from "../src/store/beads_parse.ts";
import { bd, type ScratchDb, scratchDb, scratchSkipReason } from "./scratch_db.ts";
import { sampleTemplate } from "./gate_support.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`gate store tests skipped: ${skip}`);

async function withDb(fn: (beadsDir: string, db: ScratchDb) => Promise<void>) {
  const db = await scratchDb();
  assert(typeof db !== "string");
  try {
    await fn(db.beadsDir, db);
  } finally {
    await db.dispose();
  }
}

const store = (beadsDir: string, runner?: BdRunner) =>
  new GateStore({
    beadsDir,
    session: "o1",
    runner,
    clock: () => new Date("2030-01-01T00:00:00Z"),
  });

/**
 * A runner that runs the real bd and then fails once, as a crash after the write would: the
 * first call whose args match `match` has its effect but its reply is lost.
 */
function crashAfter(match: (args: string[]) => boolean): BdRunner {
  let armed = true;
  return async (args, dir, actor) => {
    const r = await defaultRunner(args, dir, actor);
    if (armed && match(args)) {
      armed = false;
      throw new Error("simulated crash after the write");
    }
    return r;
  };
}

async function show(db: ScratchDb, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await bd(db, "show", id))[0];
}

async function comments(db: ScratchDb, id: string): Promise<string[]> {
  return (JSON.parse(await bd(db, "comments", id)) as { text: string }[]).map((c) => c.text);
}

async function approvalTemplate() {
  return await sampleTemplate({
    kind: "merge_approval",
    approval: true,
    options: ["approve", "reject"],
    effects: ["merge it", "do not merge"],
    recommend: { option: "approve", reason: "checks passed" },
  });
}

Deno.test({
  name: "gate store: open creates a user-held needs-reply gate, idempotent per ASK action id",
  ignore: !!skip,
  fn: () =>
    withDb(async (beadsDir, db) => {
      const s = store(beadsDir);
      const t = await sampleTemplate();
      const r = await s.open({ action: "a-1", template: t });
      assert(r.ok && r.created === true);
      assert(r.view.valid, r.view.problems.join(";"));
      assertEquals([r.view.state, r.view.options, r.view.createdBy], [
        "open",
        ["A", "B"],
        "ASK:a-1",
      ]);
      const raw = await show(db, r.view.id);
      assertEquals(raw.assignee, "user");
      assertEquals(raw.status, "open");
      assert(
        (raw.labels as string[]).includes("gate") &&
          (raw.labels as string[]).includes("needs-reply"),
      );
      const m = raw.metadata as Record<string, string>;
      for (
        const k of [
          "gate_key",
          "gate_kind",
          "gate_approval",
          "gate_options",
          "gate_template_sha256",
          "gate_created_by",
          "gate_state",
        ]
      ) assert(m[k] !== undefined && m[k] !== "", k);
      assertEquals(m.gate_created_by, "ASK:a-1");
      assertEquals(m.gate_state, "open");

      const again = await s.open({ action: "a-1", template: t });
      assert(again.ok && again.created === false && again.view.id === r.view.id);
      assertEquals((await s.list()).length, 1);
      const other = await s.open({ action: "a-2", template: t });
      assert(other.ok && other.view.id !== r.view.id);
      assertEquals((await s.listOpen()).length, 2);

      // a bad template or action id creates nothing
      assert(!(await s.open({ action: "a-3", template: { ...t, options: ["A"] } })).ok);
      assert(!(await s.open({ action: " ", template: t })).ok);
      assertEquals((await s.list()).length, 2);
    }),
});

Deno.test({
  name: "gate store: answer closes once; wrong token, second answer, closed gate refused",
  ignore: !!skip,
  fn: () =>
    withDb(async (beadsDir, db) => {
      const s = store(beadsDir);
      const r = await s.open({ action: "a-1", template: await sampleTemplate() });
      assert(r.ok);
      const id = r.view.id;

      const wrong = await s.answer(id, "C", "user");
      assert(!wrong.ok);
      assertEquals((await show(db, id)).status, "open");
      assert(!(await s.answer(id, "approve", "user")).ok);
      assert(!(await s.answer(id, "A", "")).ok);
      assertEquals(await comments(db, id), []);

      const ok = await s.answer(id, "B", "user");
      assert(ok.ok);
      assertEquals([ok.view.state, ok.view.answer, ok.view.answeredBy], ["answered", "B", "user"]);
      assert(ok.view.valid, ok.view.problems.join(";"));
      const raw = await show(db, id);
      assertEquals(raw.status, "closed");
      assert(!(raw.labels as string[]).includes("needs-reply"), "I7: needs-reply removed");
      const m = raw.metadata as Record<string, string>;
      assertEquals([m.gate_state, m.gate_answer, m.gate_answered_by], ["answered", "B", "user"]);
      assertEquals(await comments(db, id), ["baton: gate answered B by user"]);

      // a second answer (other token, other actor) is refused and writes nothing
      assert(!(await s.answer(id, "A", "user")).ok);
      assert(!(await s.answer(id, "B", "someone-else")).ok);
      assertEquals((await show(db, id)).metadata, raw.metadata);
      assertEquals((await comments(db, id)).length, 1);
      // the same answer again is a no-op, not a second comment
      const same = await s.answer(id, "B", "user");
      assert(same.ok);
      assertEquals((await comments(db, id)).length, 1);
      assertEquals((await s.listOpen()).length, 0);
      assertEquals((await s.list()).length, 1);
    }),
});

Deno.test({
  name: "gate store: a gate this store did not create is invalid and never written",
  ignore: !!skip,
  fn: () =>
    withDb(async (beadsDir, db) => {
      const s = store(beadsDir);
      const out = JSON.parse(
        await bd(
          db,
          "create",
          "-t",
          "task",
          "-l",
          "gate,needs-reply",
          "-a",
          "user",
          "--title=raw gate",
        ),
      );
      const id = (Array.isArray(out) ? out[0] : out).id as string;
      const view = await s.get(id);
      assert(view && !view.valid);
      assertEquals((await s.listOpen()).length, 0);
      const before = await show(db, id);
      assert(!(await s.answer(id, "A", "user")).ok);
      assert(!(await s.postAccepted(id)).ok);
      assertEquals(await show(db, id), before);
      assertEquals(await comments(db, id), []);

      // a real gate whose stored template is edited with raw bd reads invalid and is not written
      const g = await s.open({ action: "a-1", template: await sampleTemplate() });
      assert(g.ok);
      await bd(db, "update", g.view.id, "--set-metadata", 'gate_options=["A","B","C"]');
      const tampered = await s.get(g.view.id);
      assert(tampered && !tampered.valid);
      assert(!(await s.answer(g.view.id, "C", "user")).ok);
      assertEquals((await show(db, g.view.id)).status, "open");
      // so does a gate a user took away from the user
      const h = await s.open({ action: "a-2", template: await sampleTemplate() });
      assert(h.ok);
      await bd(db, "update", h.view.id, "-a", "worker1");
      assert(!(await s.get(h.view.id))!.valid);
      assert(!(await s.answer(h.view.id, "A", "user")).ok);
      // a foreign task that forges gate_created_by of an ASK id blocks that id: fail closed
      await bd(
        db,
        "create",
        "-t",
        "task",
        "-l",
        "gate",
        "--metadata",
        '{"gate_created_by":"ASK:forged"}',
        "--title=forged",
      );
      const clash = await s.open({ action: "forged", template: await sampleTemplate() });
      assert(!clash.ok);
    }),
});

Deno.test({
  name: "gate store: postAccepted posts the accepted tokens once on an open approval gate",
  ignore: !!skip,
  fn: () =>
    withDb(async (beadsDir, db) => {
      const s = store(beadsDir);
      const g = await s.open({ action: "a-1", template: await approvalTemplate() });
      assert(g.ok);
      const id = g.view.id;
      const first = await s.postAccepted(id);
      assert(first.ok && first.posted === true);
      const second = await s.postAccepted(id);
      assert(second.ok && second.posted === false);
      assertEquals(await comments(db, id), [
        "baton: this gate is answered only with one of these tokens: approve, reject",
      ]);
      // the gate stays open and still needs a reply
      const raw = await show(db, id);
      assertEquals(raw.status, "open");
      assert((raw.labels as string[]).includes("needs-reply"));
      // a non-approval gate takes its answer through RECEIVE: refused
      const plain = await s.open({ action: "a-2", template: await sampleTemplate() });
      assert(plain.ok);
      assert(!(await s.postAccepted(plain.view.id)).ok);
      assertEquals(await comments(db, plain.view.id), []);
      // an answered gate takes no more comments
      assert((await s.answer(id, "approve", "user")).ok);
      assert(!(await s.postAccepted(id)).ok);
      assertEquals((await comments(db, id)).length, 2);
    }),
});

Deno.test({
  name:
    "gate store: postReview posts one review comment, also on a gate closed outside baton; a foreign gate is refused",
  ignore: !!skip,
  fn: () =>
    withDb(async (beadsDir, db) => {
      const s = store(beadsDir);
      const g = await s.open({ action: "a-1", template: await sampleTemplate() });
      assert(g.ok);
      const id = g.view.id;
      const text = "baton RULE_REVIEW r-1 (gate x): no_rule\nreason: one-off";
      const first = await s.postReview(id, text);
      assert(first.ok && first.posted === true);
      const second = await s.postReview(id, text);
      assert(second.ok && second.posted === false);
      assertEquals(await comments(db, id), [text]);
      // the user runs `bd close`: the gate reads invalid, but its review is still recordable
      await bd(db, "close", id, "--force");
      const text2 = "baton RULE_REVIEW r-2 (gate x): no_rule";
      const after = await s.postReview(id, text2);
      assert(after.ok && after.posted === true && !after.view.valid);
      assertEquals((await comments(db, id)).length, 2);
      // a task baton did not create is never written; empty text is refused
      const out = JSON.parse(
        await bd(db, "create", "-t", "task", "-l", "gate", "--title=raw gate"),
      );
      const raw = (Array.isArray(out) ? out[0] : out).id as string;
      assert(!(await s.postReview(raw, text)).ok);
      assertEquals(await comments(db, raw), []);
      assert(!(await s.postReview(id, "  ")).ok);
    }),
});

Deno.test({
  name: "gate store: crash windows complete on retry without a second gate or comment",
  ignore: !!skip,
  fn: () =>
    withDb(async (beadsDir, db) => {
      // open: bd create succeeded, the reply was lost
      const t = await sampleTemplate();
      const crashing = store(beadsDir, crashAfter((a) => a[0] === "create"));
      let threw = false;
      try {
        await crashing.open({ action: "a-1", template: t });
      } catch {
        threw = true;
      }
      assert(threw);
      const retry = await store(beadsDir).open({ action: "a-1", template: t });
      assert(retry.ok && retry.created === false && retry.view.valid);
      assertEquals((await store(beadsDir).list()).length, 1);

      // open: the create worked, the read-back after it failed
      const t2 = await sampleTemplate({ why: "another reason" });
      const readFail = store(beadsDir, crashAfter((a) => a[0] === "create"));
      try {
        await readFail.open({ action: "a-2", template: t2 });
      } catch { /* crash */ }
      const retry2 = await store(beadsDir).open({ action: "a-2", template: t2 });
      assert(retry2.ok && retry2.created === false);
      assertEquals((await store(beadsDir).list()).length, 2);

      // answer: the gate was closed, the comment was not posted
      const id = retry.view.id;
      const noComment = store(beadsDir, crashAfter((a) => a[0] === "update"));
      try {
        await noComment.answer(id, "A", "user");
      } catch { /* crash */ }
      assertEquals((await show(db, id)).status, "closed");
      const done = await store(beadsDir).answer(id, "A", "user");
      assert(done.ok);
      assertEquals(await comments(db, id), ["baton: gate answered A by user"]);
      assertEquals((await store(beadsDir).answer(id, "A", "user")).ok, true);
      assertEquals((await comments(db, id)).length, 1);
      // ... and a different token still cannot reopen the question
      assert(!(await store(beadsDir).answer(id, "B", "user")).ok);

      // answer: the comment was posted, the reply was lost
      const id2 = retry2.view.id;
      const lost = store(beadsDir, crashAfter((a) => a[0] === "comments" && a[1] === "add"));
      try {
        await lost.answer(id2, "B", "user");
      } catch { /* crash */ }
      assert((await store(beadsDir).answer(id2, "B", "user")).ok);
      assertEquals((await comments(db, id2)).length, 1);

      // postAccepted: the comment was posted, the reply was lost
      const ap = await store(beadsDir).open({ action: "a-3", template: await approvalTemplate() });
      assert(ap.ok);
      const postLost = store(beadsDir, crashAfter((a) => a[0] === "comments" && a[1] === "add"));
      try {
        await postLost.postAccepted(ap.view.id);
      } catch { /* crash */ }
      const again = await store(beadsDir).postAccepted(ap.view.id);
      assert(again.ok && again.posted === false);
      assertEquals((await comments(db, ap.view.id)).length, 1);
    }),
});

Deno.test("gate store: the constructor needs an absolute beadsDir and a session", () => {
  let n = 0;
  for (const o of [{ beadsDir: "rel", session: "s" }, { beadsDir: "/x/.beads", session: "" }]) {
    try {
      new GateStore(o);
    } catch {
      n++;
    }
  }
  assertEquals(n, 2);
});

// --- the pure read side (no bd) ---

const ID = { session: "o1", user: "user", orchestrator: "orchestrator" };

let created: string[] = [];

async function goodIssue(): Promise<BeadsIssue> {
  const t = await sampleTemplate();
  // the same fields open() writes, built through a fake runner that records the create call
  created = [];
  const s = new GateStore({
    beadsDir: "/x/.beads",
    session: "o1",
    runner: (args) => {
      if (args[0] === "list") return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
      if (args[0] === "create") {
        created = args;
        return Promise.resolve({ code: 0, stdout: '[{"id":"t-1"}]', stderr: "" });
      }
      return Promise.resolve({ code: 1, stdout: "", stderr: "stop" });
    },
  });
  try {
    await s.open({ action: "z", template: t });
  } catch { /* the read-back is not served */ }
  const metadata = JSON.parse(created[created.indexOf("--metadata") + 1]);
  return {
    id: "t-1",
    title: "Gate",
    status: "open",
    assignee: "user",
    labels: ["gate", "needs-reply"],
    metadata,
    dependencies: [],
    type: "task",
  };
}

Deno.test("gate view: what open() writes reads valid; each tamper reads invalid", async () => {
  const good = await goodIssue();
  const v = await toGateView(good, ID);
  assert(v.valid, v.problems.join(";"));
  assert(v.intact, "what open() writes is intact");
  assertEquals(v.state, "open");
  const bad = async (patch: Partial<BeadsIssue>, part: string) => {
    const x = await toGateView({ ...good, ...patch }, ID);
    assert(!x.valid && x.problems.some((p) => p.includes(part)), `${part}: ${x.problems}`);
    // `intact` is about the scene only: template, hash, key, kind, approval, options, creator
    const sceneParts = [
      "no `gate` label",
      "hash",
      "gate_key",
      "gate_kind",
      "gate_approval",
      "stored template",
    ];
    const sceneBroken = sceneParts.includes(part) || part === "stored template invalid" ||
      part === "missing" || part === "not created by ASK";
    assertEquals(x.intact, !sceneBroken, `${part}: intact=${x.intact}`);
  };
  await bad({ labels: ["needs-reply"] }, "no `gate` label");
  await bad({ labels: ["gate"] }, "needs-reply");
  await bad({ assignee: "worker1" }, "held by the user");
  await bad({ status: "closed" }, "not open");
  await bad({ metadata: { ...good.metadata, gate_created_by: "RECEIVE:x" } }, "not created by ASK");
  await bad({ metadata: { ...good.metadata, gate_template_sha256: "0" } }, "hash");
  await bad({ metadata: { ...good.metadata, gate_key: "0" } }, "gate_key");
  await bad({ metadata: { ...good.metadata, gate_kind: "other" } }, "gate_kind");
  await bad({ metadata: { ...good.metadata, gate_approval: "true" } }, "gate_approval");
  await bad({ metadata: { ...good.metadata, gate_state: "weird" } }, "gate_state");
  await bad({ metadata: { ...good.metadata, gate_answer: "A" } }, "has an answer");
  await bad({ metadata: { ...good.metadata, gate_template: "{}" } }, "stored template invalid");
  await bad({ metadata: {} }, "missing");
  // answered: closed, no needs-reply, answer among the options
  const answered = await toGateView({
    ...good,
    status: "closed",
    labels: ["gate"],
    metadata: { ...good.metadata, gate_state: "answered", gate_answer: "A" },
  }, ID);
  assert(answered.valid, answered.problems.join(";"));
  const wrongAnswer = await toGateView({
    ...good,
    status: "closed",
    labels: ["gate"],
    metadata: { ...good.metadata, gate_state: "answered", gate_answer: "Z" },
  }, ID);
  assert(!wrongAnswer.valid);
  // a closed gate that kept needs-reply violates I7
  const i7 = await toGateView({
    ...good,
    status: "closed",
    metadata: { ...good.metadata, gate_state: "answered", gate_answer: "A" },
  }, ID);
  assert(!i7.valid && i7.problems.some((p) => p.includes("I7")), i7.problems.join(";"));
});

Deno.test("gate store: the create call carries the user assignee, both labels and the metadata", async () => {
  const good = await goodIssue();
  const at = (flag: string) => created[created.indexOf(flag) + 1];
  assertEquals(at("-a"), "user");
  assertEquals(at("-l"), "gate,needs-reply");
  assertEquals(at("-t"), "task");
  assertEquals(good.metadata.gate_options, '["A","B"]');
  assert(created.some((a) => a.startsWith("--title=")));
});
