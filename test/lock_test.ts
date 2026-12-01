import { assert, assertEquals, assertRejects } from "./deps.ts";
import { acquireDirLock } from "../src/log/lock.ts";
import { tempDir } from "./scratch_db.ts";

const DEAD = 999999;
const isAlive = (pid: number) => pid !== DEAD;
const tick = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function plantDeadLock(dir: string): void {
  Deno.mkdirSync(dir);
  Deno.writeTextFileSync(`${dir}/owner`, JSON.stringify({ pid: DEAD, token: "dead" }));
}

Deno.test("lock: a delayed reclaimer with a stale verdict cannot remove a replacement lock", async () => {
  const root = await tempDir();
  try {
    const dir = `${root}/l.lock`;
    plantDeadLock(dir);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    // B sees the dead owner first, then stalls before reclaiming.
    const b = acquireDirLock({
      dir,
      what: "b",
      pid: 2,
      isAlive,
      sleep: () => tick(1),
      polls: 20,
      onStaleObserved: () => gate,
    });
    const bOutcome = b.then(() => "acquired", (e: Error) => e.message);
    await tick(20); // B has observed the dead owner and is parked on the gate
    const releaseA = await acquireDirLock({
      dir,
      what: "a",
      pid: 1,
      isAlive,
      sleep: () => tick(1),
    });
    open(); // B resumes with its old verdict while A holds a live lock
    const outcome = await bOutcome;
    assert(outcome.includes("could not take the lock"), `B must time out, got: ${outcome}`);
    const own = JSON.parse(await Deno.readTextFile(`${dir}/owner`));
    assertEquals(own.pid, 1); // A's lock survived
    await releaseA();
    const releaseB = await acquireDirLock({
      dir,
      what: "b2",
      pid: 2,
      isAlive,
      sleep: () => tick(1),
    });
    await releaseB();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("lock: the delayed reclaimer is refused with a clear timeout error", async () => {
  const root = await tempDir();
  try {
    const dir = `${root}/l.lock`;
    plantDeadLock(dir);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const b = acquireDirLock({
      dir,
      what: "op-b",
      pid: 2,
      isAlive,
      sleep: () => tick(1),
      polls: 3,
      onStaleObserved: () => gate,
    });
    const settled = assertRejects(() => b, Error, "op-b: could not take the lock");
    await tick(20);
    const releaseA = await acquireDirLock({
      dir,
      what: "a",
      pid: 1,
      isAlive,
      sleep: () => tick(1),
    });
    open();
    await settled;
    await releaseA();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("lock: 8 concurrent acquirers over a dead owner never overlap", async () => {
  for (let round = 0; round < 5; round++) {
    const root = await tempDir();
    try {
      const dir = `${root}/l.lock`;
      plantDeadLock(dir);
      let inside = 0;
      let max = 0;
      let entered = 0;
      await Promise.all(Array.from({ length: 8 }, async (_, n) => {
        const release = await acquireDirLock({
          dir,
          what: `c${n}`,
          pid: 100 + n,
          isAlive,
          sleep: () => tick(1 + Math.floor(Math.random() * 3)),
          polls: 5000,
          onStaleObserved: () => tick(Math.floor(Math.random() * 10)),
        });
        inside++;
        entered++;
        max = Math.max(max, inside);
        await tick(Math.floor(Math.random() * 5));
        inside--;
        await release();
      }));
      assertEquals(max, 1);
      assertEquals(entered, 8);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("lock: a dead reclaim guard is taken over so reclamation is not wedged", async () => {
  const root = await tempDir();
  try {
    const dir = `${root}/l.lock`;
    plantDeadLock(dir);
    Deno.mkdirSync(`${dir}.reclaim`);
    Deno.writeTextFileSync(`${dir}.reclaim/owner`, JSON.stringify({ pid: DEAD }));
    const release = await acquireDirLock({ dir, what: "x", pid: 1, isAlive, sleep: () => tick(1) });
    await release();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
