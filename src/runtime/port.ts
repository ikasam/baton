// Runtime adapter port (spec §3.1, J). The core talks to a session only through
// this interface and never names a runtime: nothing under src/core, src/store,
// src/log or src/cli may import from a concrete adapter such as ./herdr/.

import type { SessionRecord } from "../log/sessions.ts";

/** Result of `send` / `notify`. Closed set. */
export type SendResult = "delivered" | "busy_timeout" | "dialog" | "gone";

/** Result of `state`. Closed set. */
export type RuntimeState =
  | "absent"
  | "starting"
  | "idle"
  | "working"
  | "dialog"
  | "exited"
  | "unknown";

/** What `create` needs to start one session. */
export interface SessionSpec {
  /** Session id (L6 key). `create` is idempotent per id. */
  id: string;
  cwd: string;
  /** Exactly the environment the session gets, besides what the runtime itself adds. */
  env: Record<string, string>;
  model: string;
  agent_definition: string;
  role: string;
  /** A prompt file delivered with `send` once the session is ready. */
  promptFile?: string;
  /**
   * `agent` (default): start the coding agent. `shell`: leave a bare shell, used
   * for adapter checks that must not start an agent.
   */
  launch?: "agent" | "shell";
  /**
   * The label of the runtime workspace the session must start in. Unset: the runtime's own default
   * (for Herdr, the workspace of the process that creates it, which is the orchestrator's). Set:
   * the session is created there or not at all.
   */
  workspace?: string;
  /** True when this restarts an existing session (see resume.ts). */
  resume?: boolean;
}

export interface CreateResult {
  /** The L6 record the adapter wrote. */
  record: SessionRecord;
  /** Outcome of delivering `promptFile`, or `none` when there was none. */
  prompt: SendResult | "none";
}

export interface RuntimeAdapter {
  /** Start a session; idempotent per session id; writes L6. */
  create(spec: SessionSpec): Promise<CreateResult>;
  /** Deliver the text of `file` only when `state` is `idle` confirmed twice. */
  send(handle: string, file: string): Promise<SendResult>;
  /**
   * Never throws: a failed read is `unknown`, and `onUnknown` is then told why (the failure, or
   * the state value the runtime reported that the adapter does not know).
   */
  state(handle: string, onUnknown?: (why: string) => void): Promise<RuntimeState>;
  /**
   * Restart a stopped session with cwd, env, model and agent definition from L6.
   * Returns the L6 record written for the restarted session (its handle may differ).
   */
  resume(target: string | SessionRecord): Promise<SessionRecord>;
  /** Stop the session and confirm `absent`; throws when it is still there. */
  stop(handle: string): Promise<void>;
  /** Deliver the fixed prompt `run baton next` (no content) to an idle session. */
  notify(handle: string): Promise<SendResult>;
}

/** The fixed notify prompt. */
export const NOTIFY_PROMPT = "run baton next";
