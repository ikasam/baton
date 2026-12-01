// L6 session record (spec §1): `sessions.json`, one entry per session id. The
// file is replaced atomically (write a temp file in the same directory, then
// rename), so a reader never sees a half-written file. The path is a
// constructor argument; nothing touches the disk at import time.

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

interface FileShape {
  version: 1;
  sessions: Record<string, SessionRecord>;
}

export class SessionRegistry {
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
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
   * Insert or replace one session. Read-modify-write without a lock: two
   * processes writing at the same instant can lose one update (the file itself
   * is never torn). A lock arrives with the runtime adapters (child 2).
   */
  async upsert(rec: SessionRecord): Promise<void> {
    const file = await this.#read();
    file.sessions[rec.id] = rec;
    await this.#write(file);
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
