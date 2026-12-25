// The Herdr runtime adapter: the port (../port.ts) over the `herdr` CLI.
//
// Handle = Herdr pane id (`w1:p2`). A session is one tab holding one pane.
// Herdr agent commands accept that pane id, so the handle works for both agent
// sessions and the bare shells used in adapter checks.
//
// Only a tab or pane this adapter created is ever closed: `stop` closes the
// session's own handle and nothing else. Env values travel as `--env K=V`
// arguments; errors name keys only and scrub values.

import { acquireDirLock, pidAlive } from "../../log/lock.ts";
import type { SessionRecord } from "../../log/sessions.ts";
import {
  type CreateResult,
  NOTIFY_PROMPT,
  type RuntimeAdapter,
  type RuntimeState,
  type SendResult,
  type SessionSpec,
} from "../port.ts";
import { buildResumeSpec, checkEnv } from "../resume.ts";
import { DEFAULT_SEND_POLICY, readPrompt, type SendPolicy, sendProtocol } from "../send.ts";
import { realRunner, type Runner } from "./run.ts";
import { containsExpected, dialogLines } from "./screen.ts";

/** The slice of the L6 registry the adapter needs (`SessionRegistry` fits). */
export interface SessionStore {
  get(id: string): Promise<SessionRecord | null>;
  list(): Promise<SessionRecord[]>;
  upsert(rec: SessionRecord): Promise<void>;
}

export interface HerdrOptions {
  store: SessionStore;
  run?: Runner;
  sleep?: (ms: number) => Promise<void>;
  getEnv?: (name: string) => string | undefined;
  sendPolicy?: SendPolicy;
  /** Agent kind passed to `herdr agent start`. */
  kind?: string;
  /** Directory for the per-session create locks. */
  lockDir?: string;
  /** The L6 sessions file; when `lockDir` is absent the locks go beside it. */
  sessionsPath?: string;
  /** Is this pid running? Default: `kill -0` semantics via the OS. */
  isAlive?: (pid: number) => boolean;
  /** Clock for the ownerless-lock grace only; never the wait bound. */
  now?: () => number;
  pid?: number;
  /** Bound on lock polls (not wall-clock) and the sleep between them. */
  lockPolls?: number;
  lockPollMs?: number;
  ownerGraceMs?: number;
}

function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : ".";
}

/** A failed herdr call. `code` is herdr's own error code when it gave one. */
export class HerdrError extends Error {
  constructor(readonly op: string, readonly code: string | null, detail: string) {
    super(`herdr ${op} failed${code ? ` (${code})` : ""}${detail ? `: ${detail}` : ""}`);
    this.name = "HerdrError";
  }
}

/**
 * The L6 record plus what only this adapter knows. The registry keeps the extra
 * fields as written. A record without `launch` is read as an agent session, the
 * safe reading: a bare shell prompt is never fed text for such a session.
 */
export interface HerdrRecord extends SessionRecord {
  /** How the session was created. Only `shell` sessions may be idle at a shell prompt. */
  launch?: "agent" | "shell";
  /** The tab this adapter created for the session. */
  tab_id?: string;
  /** The workspace label the session was created in; a resume starts in the same one. */
  workspace?: string;
  /** True from create until the prompt file was delivered. */
  prompt_pending?: boolean;
}

/** An argument herdr would read as an option (its parser has no `--` guard for these). */
function checkArg(what: string, v: string): void {
  if (v.startsWith("-") || /[\0\r\n]/.test(v)) {
    throw new Error(`${what} must not start with '-' or contain a NUL or newline`);
  }
}

interface PaneInfo {
  pane_id: string;
  tab_id: string;
  agent?: string;
  agent_status?: string;
  interactive_ready?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Seconds-free bound for confirming a close: reads, 200 ms apart. */
const STOP_POLLS = 10, STOP_POLL_MS = 200;
const LIVE: ReadonlySet<RuntimeState> = new Set(["starting", "idle", "working", "dialog"]);

/** Herdr agent names: `[a-z][a-z0-9_-]{0,31}`. */
export function agentName(id: string): string {
  const s = ("b-" + id.toLowerCase().replace(/[^a-z0-9_-]/g, "-")).slice(0, 32);
  return s;
}

/** The argv after `--` for the claude agent. Throws when a resume has no Claude session id. */
export function claudeArgs(spec: SessionSpec): string[] {
  const out: string[] = [];
  // The Claude session id: the spec's `CLAUDE_SESSION_ID` env entry when it is a UUID (what the
  // transcript lookup reads first), else the session id itself when that is a UUID.
  const fromEnv = spec.env?.["CLAUDE_SESSION_ID"];
  const sid = fromEnv !== undefined && UUID.test(fromEnv)
    ? fromEnv
    : UUID.test(spec.id)
    ? spec.id
    : undefined;
  if (spec.resume) {
    if (!sid) {
      throw new Error("cannot resume: the session id is not a Claude session id (UUID)");
    }
    out.push("--resume", sid);
  } else if (sid) out.push("--session-id", sid);
  if (spec.model) out.push("--model", spec.model);
  if (spec.agent_definition) out.push("--agent", spec.agent_definition);
  return out;
}

export class HerdrAdapter implements RuntimeAdapter {
  readonly #store: SessionStore;
  readonly #run: Runner;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #getEnv: (name: string) => string | undefined;
  readonly #policy: SendPolicy;
  readonly #kind: string;
  readonly #lockDirOpt: string | undefined;
  readonly #isAlive: (pid: number) => boolean;
  readonly #now: () => number;
  readonly #pid: number;
  readonly #lockPolls: number;
  readonly #lockPollMs: number;
  readonly #ownerGraceMs: number;

  constructor(o: HerdrOptions) {
    this.#store = o.store;
    this.#run = o.run ?? realRunner;
    this.#sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#getEnv = o.getEnv ?? ((n) => Deno.env.get(n));
    this.#policy = o.sendPolicy ?? DEFAULT_SEND_POLICY;
    this.#kind = o.kind ?? "claude";
    this.#lockDirOpt = o.lockDir ??
      (o.sessionsPath ? `${dirOf(o.sessionsPath)}/session-locks` : undefined);
    this.#isAlive = o.isAlive ?? pidAlive;
    this.#now = o.now ?? Date.now;
    this.#pid = o.pid ?? Deno.pid;
    this.#lockPolls = o.lockPolls ?? 300;
    this.#lockPollMs = o.lockPollMs ?? 100;
    this.#ownerGraceMs = o.ownerGraceMs ?? 5000;
  }

  /** Never touched at import or construction; created on the first create. */
  #lockDir(): string {
    return this.#lockDirOpt ??
      `${Deno.env.get("TMPDIR")?.replace(/\/$/, "") ?? "/tmp"}/baton-session-locks`;
  }

  // --- herdr calls -------------------------------------------------------------

  /** Every env value, of any length, is replaced (longest first); errors name keys only. */
  #scrub(s: string, secrets: readonly string[]): string {
    let out = s;
    for (const v of [...secrets].filter((x) => x !== "").sort((a, b) => b.length - a.length)) {
      out = out.split(v).join("<redacted>");
    }
    return out;
  }

  /** Run herdr; returns stdout on exit 0, else throws a HerdrError. */
  async #herdr(args: readonly string[], secrets: readonly string[] = []): Promise<string> {
    const op = args.slice(0, 2).join(" ");
    let r;
    try {
      r = await this.#run(args);
    } catch (e) {
      throw new HerdrError(op, null, this.#scrub((e as Error).name, secrets));
    }
    if (r.code === 0) return r.stdout;
    let code: string | null = null, message = "";
    try {
      const j = JSON.parse(r.stderr);
      code = typeof j?.error?.code === "string" ? j.error.code : null;
      message = typeof j?.error?.message === "string" ? j.error.message : "";
    } catch {
      message = r.stderr.trim().split("\n")[0] ?? "";
    }
    throw new HerdrError(
      op,
      code === null ? null : this.#scrub(code, secrets),
      this.#scrub(message, secrets),
    );
  }

  async #json(
    args: readonly string[],
    secrets: readonly string[] = [],
  ): Promise<Record<string, unknown>> {
    const out = await this.#herdr(args, secrets);
    try {
      const j = JSON.parse(out);
      return (j?.result ?? {}) as Record<string, unknown>;
    } catch {
      throw new HerdrError(args.slice(0, 2).join(" "), null, "output is not JSON");
    }
  }

  /** The pane, or null when herdr says it does not exist. */
  async #pane(handle: string): Promise<PaneInfo | null> {
    checkArg("handle", handle);
    try {
      const res = await this.#json(["pane", "get", handle]);
      return res.pane as PaneInfo;
    } catch (e) {
      if (e instanceof HerdrError && e.code === "pane_not_found") return null;
      throw e;
    }
  }

  /** The record this adapter wrote for `handle` (the newest when a handle was reused). */
  async #recordFor(handle: string): Promise<HerdrRecord | null> {
    const all = (await this.#store.list()) as HerdrRecord[];
    return all.filter((r) => r.runtime === "herdr" && r.handle === handle).at(-1) ?? null;
  }

  #screen(handle: string): Promise<string> {
    checkArg("handle", handle);
    return this.#herdr(["pane", "read", handle, "--source", "visible"]);
  }

  /** The visible screen text of a session (not part of the port; for checks and diagnosis). */
  readScreen(handle: string): Promise<string> {
    return this.#screen(handle);
  }

  // --- port --------------------------------------------------------------------

  async state(handle: string, onUnknown?: (why: string) => void): Promise<RuntimeState> {
    try {
      const pane = await this.#pane(handle);
      if (pane === null) return "absent";
      if (pane.agent) return await this.#agentState(pane, onUnknown);
      // No agent in the pane. Only a session created as a plain shell may sit at a shell
      // prompt; for an agent session (or a handle with no record) the agent has gone and
      // the prompt must never be fed to the shell.
      if ((await this.#recordFor(handle))?.launch === "shell") {
        return await this.#shellState(pane, onUnknown);
      }
      return "exited";
    } catch (e) {
      onUnknown?.(e instanceof Error ? e.message : String(e));
      return "unknown";
    }
  }

  async #agentState(pane: PaneInfo, onUnknown?: (why: string) => void): Promise<RuntimeState> {
    if (pane.interactive_ready === false) return "starting";
    switch (pane.agent_status) {
      case "working":
        return "working";
      case "blocked":
        return "dialog";
      case "idle":
      case "done":
      case "unknown": {
        // Herdr may not recognise a dialog it has not seen before: the screen has the last word.
        if (dialogLines(await this.#screen(pane.pane_id)).length) return "dialog";
        if (pane.agent_status !== "unknown") return "idle";
        onUnknown?.('herdr reports agent_status "unknown"');
        return "unknown";
      }
      default:
        onUnknown?.(`unrecognized agent_status ${JSON.stringify(pane.agent_status ?? null)}`);
        return "unknown";
    }
  }

  /** A pane with no agent: idle when only its shell runs in the foreground. */
  async #shellState(pane: PaneInfo, onUnknown?: (why: string) => void): Promise<RuntimeState> {
    const res = await this.#json(["pane", "process-info", "--pane", pane.pane_id]);
    const info = res.process_info as
      | { shell_pid?: number; foreground_processes?: { pid: number }[] }
      | undefined;
    const fg = info?.foreground_processes ?? [];
    if (!info || info.shell_pid === undefined) {
      onUnknown?.("herdr process-info gave no shell_pid");
      return "unknown";
    }
    if (fg.length !== 1 || fg[0].pid !== info.shell_pid) return "working";
    return (await this.#screen(pane.pane_id)).trim() ? "idle" : "starting";
  }

  async #deliver(handle: string, text: string): Promise<"delivered" | "dialog" | "gone"> {
    try {
      const pane = await this.#pane(handle);
      if (pane === null) return "gone";
      if (!pane.agent) {
        // `pane run` is for sessions created as a shell only; an agent that exited is gone.
        if ((await this.#recordFor(handle))?.launch !== "shell") return "gone";
        await this.#herdr(["pane", "run", handle, text]);
        return "delivered";
      }
      await this.#herdr(["agent", "prompt", handle, text]);
      // A dialog can swallow the typed text; look once without waiting.
      const screen = await this.#screen(handle);
      if (dialogLines(screen).length && !containsExpected(screen, text)) return "dialog";
      return "delivered";
    } catch (e) {
      if (e instanceof HerdrError) {
        if (e.code === "agent_blocked") return "dialog";
        if (e.code === "pane_not_found" || e.code === "agent_not_found") return "gone";
      }
      throw e;
    }
  }

  async #sendText(handle: string, text: string): Promise<SendResult> {
    return await sendProtocol({
      state: () => this.state(handle),
      deliver: () => this.#deliver(handle, text),
      sleep: this.#sleep,
    }, this.#policy);
  }

  async send(handle: string, file: string): Promise<SendResult> {
    return await this.#sendText(handle, await readPrompt(file));
  }

  notify(handle: string): Promise<SendResult> {
    return this.#sendText(handle, NOTIFY_PROMPT);
  }

  async create(spec: SessionSpec): Promise<CreateResult> {
    // One create per session id at a time, across adapter instances and processes.
    const release = await this.#lock(spec.id);
    try {
      return await this.#create(spec);
    } finally {
      await release();
    }
  }

  async #create(spec: SessionSpec): Promise<CreateResult> {
    const existing = (await this.#store.get(spec.id)) as HerdrRecord | null;
    if (existing && existing.runtime === "herdr") {
      // The liveness check runs for `resume: true` too: a live session never gets a second tab.
      const s = await this.state(existing.handle);
      if (LIVE.has(s)) {
        if (spec.resume) throw new Error(`create: the session is still ${s}; stop it first`);
        // A prompt whose delivery did not complete is retried, not reported as `none`.
        if (existing.prompt_pending && spec.promptFile) {
          return await this.#deliverPrompt(existing, spec.promptFile);
        }
        return { record: existing, prompt: "none" };
      }
      // A replacement only after a positive "gone". `unknown` may be a transient failure of
      // the check: the record stays as it is and nothing is spawned.
      if (s !== "absent" && s !== "exited") {
        throw new Error(
          `create: the state of the existing session could not be determined (${s}); nothing spawned`,
        );
      }
      // An exited session still owns its pane (left at a shell): close it before the record
      // is replaced. A failed or unconfirmed close throws; the record stays, nothing spawns.
      if (s === "exited") await this.stop(existing.handle);
    }
    return await this.#spawn(spec, "starting");
  }

  // --- per-session lock --------------------------------------------------------

  /**
   * Take the lock for `id`: an atomic `mkdir` of `<lockDir>/<id>.lock` holding an `owner`
   * file with the holder's pid. A lock whose holder pid is dead is stolen (by an atomic
   * rename, so only one stealer wins). A lock with no owner file yet is given
   * `ownerGraceMs` of the injected clock before it counts as abandoned. The wait is a
   * bounded number of polls, never a wall-clock deadline.
   */
  #lock(id: string): Promise<() => Promise<void>> {
    return acquireDirLock({
      dir: `${this.#lockDir()}/${encodeURIComponent(id)}.lock`,
      what: "session lock (create/resume)",
      sleep: this.#sleep,
      isAlive: this.#isAlive,
      now: this.#now,
      pid: this.#pid,
      polls: this.#lockPolls,
      pollMs: this.#lockPollMs,
      ownerGraceMs: this.#ownerGraceMs,
    });
  }

  async resume(target: string | SessionRecord): Promise<SessionRecord> {
    // Find the session id without trusting a possibly stale record, then take the same
    // per-session lock create() uses and re-resolve the CURRENT L6 record under it.
    let id: string | undefined;
    if (typeof target === "string") {
      const all = (await this.#store.list()) as HerdrRecord[];
      // The id wins; the handle is consulted only when no id matches.
      id = (all.find((r) => r.id === target) ?? all.find((r) => r.handle === target))?.id;
    } else id = target.id;
    if (!id) throw new Error("resume: no session record for that handle");
    const release = await this.#lock(id);
    try {
      // The caller's object is a hint only; the stored record is the truth. The caller's copy
      // is used only when L6 has no record for the id at all.
      const record =
        ((await this.#store.get(id)) ?? (typeof target === "string" ? null : target)) as
          | HerdrRecord
          | null;
      if (!record) throw new Error("resume: no session record for that handle");
      const s = await this.state(record.handle);
      if (s !== "absent" && s !== "exited") {
        throw new Error(`resume: the old handle is still ${s}; stop it first`);
      }
      // Close the exited session's own pane first (same rule as create); throws if not absent.
      if (s === "exited") await this.stop(record.handle);
      const spec: SessionSpec = {
        ...buildResumeSpec(record, this.#getEnv),
        launch: record.launch ?? "agent",
        ...(record.workspace ? { workspace: record.workspace } : {}),
      };
      // L6 keeps the record's own env, not the allowlisted process entries added for the spawn.
      return (await this.#spawn(spec, "resuming", record.env)).record;
    } finally {
      await release();
    }
  }

  async stop(handle: string): Promise<void> {
    // Only a session this adapter created (an L6 record with this handle) may be closed.
    const rec = await this.#recordFor(handle);
    if (!rec) throw new Error("stop: not a session this adapter created; nothing closed");
    const pane = await this.#pane(handle);
    if (pane !== null) {
      if (rec.tab_id && pane.tab_id !== rec.tab_id) {
        throw new Error("stop: the pane is no longer in the session's tab; nothing closed");
      }
      // Close the whole tab only when this pane is all of it.
      let alone = false;
      try {
        const tab = (await this.#json(["tab", "get", pane.tab_id])).tab as
          | { pane_count?: number }
          | undefined;
        alone = tab?.pane_count === 1;
      } catch { /* fall back to closing the pane */ }
      if (alone) await this.#herdr(["tab", "close", pane.tab_id]);
      else await this.#herdr(["pane", "close", handle]);
    }
    for (let i = 0; i < STOP_POLLS; i++) {
      if (await this.state(handle) === "absent") return;
      await this.#sleep(STOP_POLL_MS);
    }
    throw new Error(`stop: ${handle} is still present after close`);
  }

  /** The id of the one workspace labeled `label`; throws when there is none or more than one. */
  async #workspaceId(label: string): Promise<string> {
    checkArg("workspace", label);
    const res = await this.#json(["workspace", "list"]);
    const all = (res.workspaces as { workspace_id?: string; label?: string }[] | undefined) ?? [];
    const hit = all.filter((w) => w.label === label && typeof w.workspace_id === "string");
    if (hit.length !== 1) {
      throw new HerdrError(
        "workspace list",
        null,
        `${hit.length} workspaces are labeled "${label}" (need exactly 1); nothing started`,
      );
    }
    return hit[0].workspace_id as string;
  }

  // --- spawn -------------------------------------------------------------------

  async #spawn(
    spec: SessionSpec,
    state: SessionRecord["state"],
    recordEnv: Record<string, string> = spec.env,
  ): Promise<CreateResult> {
    checkEnv(spec.env);
    const secrets = Object.values(spec.env);
    const label = `${spec.role}: ${spec.id}`.slice(0, 80);
    // herdr's parser has no `--` guard here: refuse values it would read as options.
    checkArg("cwd", spec.cwd);
    checkArg("label", label);
    const launch = spec.launch ?? "agent";
    // A workspace that cannot be resolved to exactly one id stops the create before anything is
    // spawned: falling back to the caller's workspace is the failure this guards against.
    const workspaceId = spec.workspace === undefined
      ? undefined
      : await this.#workspaceId(spec.workspace);
    const created = await this.#json([
      "tab",
      "create",
      ...(workspaceId ? ["--workspace", workspaceId] : []),
      "--cwd",
      spec.cwd,
      "--label",
      label,
      ...Object.entries(spec.env).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
      "--no-focus",
    ], secrets);
    const pane = (created.root_pane as { pane_id?: string } | undefined)?.pane_id;
    const tab = (created.tab as { tab_id?: string } | undefined)?.tab_id;
    if (!pane || !tab) throw new HerdrError("tab create", null, "no pane id in the reply");
    const landed = (created.tab as { workspace_id?: string }).workspace_id;
    if (workspaceId !== undefined && landed !== workspaceId) {
      // The tab is this call's own and holds no agent yet: close it, spawn nothing in it.
      try {
        await this.#herdr(["tab", "close", tab], secrets);
      } catch { /* the error below is what the caller needs */ }
      throw new HerdrError(
        "tab create",
        null,
        `the tab was created in workspace ${landed ?? "(unknown)"}, not in "${spec.workspace}" ` +
          `(${workspaceId}); nothing started`,
      );
    }
    const record: HerdrRecord = {
      id: spec.id,
      runtime: "herdr",
      handle: pane,
      cwd: spec.cwd,
      env: { ...recordEnv },
      model: spec.model,
      agent_definition: spec.agent_definition,
      role: spec.role,
      state,
      launch,
      tab_id: tab,
      ...(spec.workspace !== undefined ? { workspace: spec.workspace } : {}),
      ...(spec.promptFile ? { prompt_pending: true } : {}),
    };
    try {
      if (launch === "agent") {
        await this.#herdr([
          "agent",
          "start",
          agentName(spec.id),
          "--kind",
          this.#kind,
          "--pane",
          pane,
          "--",
          ...claudeArgs(spec),
        ], secrets);
      }
      await this.#store.upsert(record);
    } catch (e) {
      // The tab is this call's own and holds no recorded session: do not leave it behind.
      try {
        await this.#herdr(["tab", "close", tab], secrets);
      } catch { /* nothing more to do */ }
      throw e;
    }
    if (!spec.promptFile) return { record, prompt: "none" };
    return await this.#deliverPrompt(record, spec.promptFile);
  }

  /** Send the prompt file; the record keeps `prompt_pending` until it was delivered. */
  async #deliverPrompt(record: HerdrRecord, file: string): Promise<CreateResult> {
    const prompt = await this.send(record.handle, file);
    if (prompt !== "delivered") return { record, prompt };
    const { prompt_pending: _p, ...rest } = record;
    await this.#store.upsert(rest);
    return { record: rest, prompt };
  }
}
