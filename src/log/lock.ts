// A small cross-process lock: an atomic `mkdir` of `<dir>` holding an `owner` file with the
// holder's pid. Shared by the L6 registry and the runtime adapters (core never imports runtime,
// so it lives here). Nothing touches the disk at import time.

export interface LockOptions {
  /** The lock directory itself (its parent is created when missing). */
  dir: string;
  /** Names the operation in the timeout error. */
  what: string;
  sleep?: (ms: number) => Promise<void>;
  /** Is this pid running? Default: an OS probe. */
  isAlive?: (pid: number) => boolean;
  /** Clock for the ownerless-lock grace only; never the wait bound. */
  now?: () => number;
  pid?: number;
  /** Bound on polls (not wall-clock) and the sleep between them. */
  polls?: number;
  pollMs?: number;
  ownerGraceMs?: number;
  /** Test hook: awaited after a stale verdict, before the reclaim guard is taken. */
  onStaleObserved?: () => Promise<void>;
}

/** Deno has no signal 0; SIGURG is ignored by default, so it probes without side effects. */
export function pidAlive(pid: number): boolean {
  try {
    Deno.kill(pid, "SIGURG" as Deno.Signal);
    return true;
  } catch (e) {
    return !(e instanceof Deno.errors.NotFound);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Take the lock and return its release. A lock whose holder pid is dead is stolen (by an
 * atomic rename, taken under a `<dir>.reclaim` guard that re-verifies the lock is still the
 * same dead incarnation, so a delayed reclaimer never removes a replacement). A lock with no owner file yet is given
 * `ownerGraceMs` of the injected clock before it counts as abandoned. The wait is a bounded
 * number of polls; running out throws a clear error. Release removes only a lock still ours.
 */
export async function acquireDirLock(o: LockOptions): Promise<() => Promise<void>> {
  const dir = o.dir;
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const isAlive = o.isAlive ?? pidAlive;
  const now = o.now ?? Date.now;
  const pid = o.pid ?? Deno.pid;
  const polls = o.polls ?? 300;
  const pollMs = o.pollMs ?? 100;
  const graceMs = o.ownerGraceMs ?? 5000;
  const token = crypto.randomUUID();
  const slash = dir.lastIndexOf("/");
  await Deno.mkdir(slash > 0 ? dir.slice(0, slash) : ".", { recursive: true });
  let ownerlessSince: number | null = null;
  let ownerlessId = "";
  let guardOwnerlessSince: number | null = null;
  for (let i = 0; i <= polls; i++) {
    try {
      await Deno.mkdir(dir);
      await Deno.writeTextFile(`${dir}/owner`, JSON.stringify({ pid, token }));
      return async () => {
        try {
          const own = JSON.parse(await Deno.readTextFile(`${dir}/owner`));
          if (own?.token !== token) return;
        } catch {
          return;
        }
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      };
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
    }
    const seen = await observe(dir);
    if (seen === "gone") continue; // released: retry now
    let stale = false;
    if (seen.pid !== null) {
      ownerlessSince = null;
      stale = !isAlive(seen.pid);
    } else {
      const t = now();
      if (ownerlessSince === null || ownerlessId !== seen.id) {
        ownerlessSince = t;
        ownerlessId = seen.id;
      }
      stale = t - ownerlessSince >= graceMs;
    }
    if (stale) {
      await o.onStaleObserved?.();
      if (await reclaim(seen)) continue;
    }
    await sleep(pollMs);
  }
  throw new Error(`${o.what}: could not take the lock within ${polls} polls; held at ${dir}`);

  // Remove the stale lock `seen` only under the reclaim guard, and only if the lock is still
  // that exact incarnation and still dead. Returns false when the guard is busy.
  async function reclaim(seen: Seen): Promise<boolean> {
    const guard = `${dir}.reclaim`;
    try {
      await Deno.mkdir(guard);
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
      await takeOverGuard(guard);
      return false;
    }
    try {
      await Deno.writeTextFile(`${guard}/owner`, JSON.stringify({ pid }));
      const again = await observe(dir);
      if (again === "gone" || again.id !== seen.id) return true; // replaced or released: re-evaluate
      if (again.pid !== null ? isAlive(again.pid) : false) return true;
      const gone = `${dir}.stale.${crypto.randomUUID()}`;
      try {
        await Deno.rename(dir, gone);
        await Deno.remove(gone, { recursive: true }).catch(() => {});
      } catch { /* already gone */ }
      return true;
    } finally {
      await Deno.remove(guard, { recursive: true }).catch(() => {});
    }
  }

  // A guard whose holder pid is dead (or that never got an owner file within the grace) is
  // moved aside so the next attempt can take it. Residual window: two processes can both see
  // the same dead guard and the slower one then moves aside a guard just re-taken by the
  // faster one; that can let two reclaimers overlap, but each still re-verifies the lock
  // identity and liveness, so only a lock that died inside that window could be misjudged.
  async function takeOverGuard(guard: string): Promise<void> {
    let holder: number | null = null;
    try {
      const own = JSON.parse(await Deno.readTextFile(`${guard}/owner`));
      if (typeof own?.pid === "number") holder = own.pid;
    } catch { /* no owner yet */ }
    let dead = false;
    if (holder !== null) {
      dead = !isAlive(holder);
    } else {
      const t = now();
      guardOwnerlessSince ??= t;
      dead = t - guardOwnerlessSince >= graceMs;
    }
    if (!dead) return;
    guardOwnerlessSince = null;
    const gone = `${guard}.stale.${crypto.randomUUID()}`;
    try {
      await Deno.rename(guard, gone);
      await Deno.remove(gone, { recursive: true }).catch(() => {});
    } catch { /* another process took it first */ }
  }
}

type Seen = { pid: number | null; id: string };

/** Identify the current lock incarnation: its owner token, or (ownerless) its dir inode+mtime. */
async function observe(dir: string): Promise<Seen | "gone"> {
  try {
    const own = JSON.parse(await Deno.readTextFile(`${dir}/owner`));
    if (typeof own?.pid === "number" && typeof own?.token === "string") {
      return { pid: own.pid, id: `token:${own.token}` };
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotFound && !(await exists(dir))) return "gone";
  }
  try {
    const st = await Deno.stat(dir);
    return {
      pid: null,
      id: `ownerless:${st.ino}:${st.mtime?.getTime()}:${st.birthtime?.getTime()}`,
    };
  } catch {
    return "gone";
  }
}
