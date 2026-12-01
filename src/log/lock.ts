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
 * atomic rename, so only one stealer wins). A lock with no owner file yet is given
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
    let ownerPid: number | null = null;
    try {
      const own = JSON.parse(await Deno.readTextFile(`${dir}/owner`));
      if (typeof own?.pid === "number") ownerPid = own.pid;
    } catch (e) {
      if (e instanceof Deno.errors.NotFound && !(await exists(dir))) continue; // released: retry now
    }
    let stale = false;
    if (ownerPid !== null) {
      ownerlessSince = null;
      stale = !isAlive(ownerPid);
    } else {
      const t = now();
      ownerlessSince ??= t;
      stale = t - ownerlessSince >= graceMs;
    }
    if (stale) {
      const gone = `${dir}.stale.${crypto.randomUUID()}`;
      try {
        await Deno.rename(dir, gone);
        await Deno.remove(gone, { recursive: true }).catch(() => {});
      } catch { /* another process took it first */ }
      continue;
    }
    await sleep(pollMs);
  }
  throw new Error(`${o.what}: could not take the lock within ${polls} polls; held at ${dir}`);
}
