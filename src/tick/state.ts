// Tick's own small state: consecutive `unknown` runtime-state observations per session
// (spec §3.3: "adapter state unknown: never send; WAIT one tick and re-read; after 3 ticks
// REPORT"). Not an L1 record: a counter that is rewritten each tick would break append-only.

export interface TickStateStore {
  load(): Promise<Record<string, number>>;
  save(unknown: Record<string, number>): Promise<void>;
}

export class FileTickState implements TickStateStore {
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
  }

  async load(): Promise<Record<string, number>> {
    try {
      const d = JSON.parse(await Deno.readTextFile(this.#path));
      return d?.version === 1 && d.unknown && typeof d.unknown === "object" ? d.unknown : {};
    } catch (e) {
      if (e instanceof Deno.errors.NotFound || e instanceof SyntaxError) return {};
      throw e;
    }
  }

  async save(unknown: Record<string, number>): Promise<void> {
    const tmp = `${this.#path}.${crypto.randomUUID()}.tmp`;
    try {
      await Deno.writeTextFile(tmp, JSON.stringify({ version: 1, unknown }) + "\n", {
        createNew: true,
      });
      await Deno.rename(tmp, this.#path);
    } catch (e) {
      try {
        await Deno.remove(tmp);
      } catch { /* nothing to clean */ }
      throw e;
    }
  }
}

export class MemoryTickState implements TickStateStore {
  data: Record<string, number> = {};
  load(): Promise<Record<string, number>> {
    return Promise.resolve({ ...this.data });
  }
  save(unknown: Record<string, number>): Promise<void> {
    this.data = { ...unknown };
    return Promise.resolve();
  }
}
