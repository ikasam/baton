// L6 session record (spec §1): `sessions.json`, one entry per session id. The
// file is replaced atomically (write a temp file in the same directory, then
// rename), so a reader never sees a half-written file. The path is a
// constructor argument; nothing touches the disk at import time.

import { acquireDirLock, type LockOptions } from "./lock.ts";

export type SessionState =
  | "planned"
  | "starting"
  | "working"
  | "waiting"
  | "rollover_requested"
  | "retiring"
  | "retired"
  | "stopped"
  | "resuming";

export interface SessionRecord {
  id: string;
  runtime: string;
  handle: string;
  cwd: string;
  env: Record<string, string>;
  model: string;
  agent_definition: string;
  role: string;
  state: SessionState;
}

/**
 * A session in one of these L6 states is never woken and never dispatched to: it was stopped, or
 * it is leaving (`rollover_requested` -> `retiring` -> `retired`). One shared test, so dispatch,
 * notify and tick cannot drift apart.
 */
/**
 * Leaving but not yet confirmed absent (`rollover_requested`, `retiring`): never woken or dispatched
 * to, yet its runtime may still be there, so it keeps occupying a worker slot until the adapter
 * says it is gone (a retire whose stop keeps failing must not free capacity).
 */
export const isLeavingState = (state: string): boolean =>
  state === "rollover_requested" || state === "retiring";

export const isGoneState = (state: string): boolean =>
  state === "stopped" || state === "retired" || state === "retiring" ||
  state === "rollover_requested";

interface FileShape {
  version: 1;
  sessions: Record<string, SessionRecord>;
}

export class SessionRegistry {
  readonly #path: string;
  readonly #lockOpts: Omit<LockOptions, "dir" | "what">;

  /** `lock` injects the clock, pid liveness and wait bound (tests); defaults suit production. */
  constructor(path: string, lock: Omit<LockOptions, "dir" | "what"> = {}) {
    this.#path = path;
    this.#lockOpts = lock;
  }

  async #read(): Promise<FileShape> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.#path);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return { version: 1, sessions: {} };
      throw e;
    }
    const data = JSON.parse(text);
    if (data?.version !== 1 || typeof data.sessions !== "object") {
      throw new Error(`unrecognised sessions file: ${this.#path}`);
    }
    return data;
  }

  async list(): Promise<SessionRecord[]> {
    return Object.values((await this.#read()).sessions);
  }

  async get(id: string): Promise<SessionRecord | null> {
    return (await this.#read()).sessions[id] ?? null;
  }

  /**
   * Insert or replace one session. The read-modify-write runs under a registry-wide lock
   * (`<path>.lock`), so upserts of any ids, from any instance or process, never lose
   * each other's records. Reads need no lock: the file is replaced atomically.
   */
  async upsert(rec: SessionRecord): Promise<void> {
    const release = await acquireDirLock({
      ...this.#lockOpts,
      dir: `${this.#path}.lock`,
      what: "sessions registry",
    });
    try {
      const file = await this.#read();
      file.sessions[rec.id] = rec;
      await this.#write(file);
    } finally {
      await release();
    }
  }

  async #write(file: FileShape): Promise<void> {
    const slash = this.#path.lastIndexOf("/");
    const dir = slash > 0 ? this.#path.slice(0, slash) : ".";
    await Deno.mkdir(dir, { recursive: true });
    const tmp = `${this.#path}.${crypto.randomUUID()}.tmp`;
    try {
      await Deno.writeTextFile(tmp, JSON.stringify(file, null, 2) + "\n", { createNew: true });
      await Deno.rename(tmp, this.#path);
    } catch (e) {
      try {
        await Deno.remove(tmp);
      } catch { /* nothing to clean */ }
      throw e;
    }
  }
}

/** `$BATON_HOME`, else `$HOME/.local/state/baton`. Pure; never creates anything. */
export function defaultStateDir(get: (name: string) => string | undefined): string {
  const explicit = get("BATON_HOME");
  if (explicit) return explicit;
  const home = get("HOME");
  if (!home) throw new Error("cannot locate the baton state dir: set BATON_HOME or HOME");
  return `${home}/.local/state/baton`;
}
