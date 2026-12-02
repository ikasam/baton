// The worker's context evidence (spec 3.2 worker decide() step 2; model `ctx` Near / Far / Unk).
// An INPUT that baton never produces: `<state dir>/context/<session id>.json`, in the shape of the
// orchestrator's rollover-evidence.json and read by the same parser (`parseEvidence`):
//
//   { "threshold_reached": true | false, "observed_at": "<ISO time>" }
//   { "context_fraction": 0..1,          "observed_at": "<ISO time>" }   (near at >= 0.8)
//
// Whatever observes the harness writes one file per session. A worker that rolled over is a NEW
// session with its own id, so a per-session file never describes the predecessor's context and no
// "reading older than the session's own start" check is needed here (unlike the orchestrator, whose
// one evidence file outlives its sessions).
//
// A missing file, an invalid session id, unreadable or malformed JSON, a wrong type, an
// out-of-range fraction, a stale (> 15 min on the injected clock) or future-dated reading is
// UNKNOWN: never an error, and unknown never gives reason 2.

import { parseEvidence } from "./rollover.ts";

export const WORKER_CONTEXT_DIR = "context";

export type WorkerContext = "near" | "far" | "unknown";

export interface WorkerContextReading {
  context: WorkerContext;
  /** Why it is unknown (or what was read), for a note; never decides anything. */
  why: string;
}

/** A plain session id: no path separator, no `..`, nothing that could leave the context dir. */
export const isPlainSessionId = (id: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes("..");

/** Parse the text of one evidence file; pure. */
export function parseWorkerContext(text: string, now: Date): WorkerContextReading {
  const e = parseEvidence(text, now);
  if (!e.known) return { context: "unknown", why: e.reason };
  return e.reached
    ? { context: "near", why: `near (observed ${e.observedAt})` }
    : { context: "far", why: `far (observed ${e.observedAt})` };
}

type Read = (path: string) => Promise<string>;

/** Read the session's evidence; every failure is `unknown`. */
export async function readWorkerContext(
  stateDir: string,
  session: string,
  now: Date,
  read: Read = (p) => Deno.readTextFile(p),
): Promise<WorkerContextReading> {
  if (!isPlainSessionId(session)) {
    return { context: "unknown", why: "the session id is not a plain id" };
  }
  let text: string;
  try {
    text = await read(`${stateDir}/${WORKER_CONTEXT_DIR}/${session}.json`);
  } catch (e) {
    return {
      context: "unknown",
      why: e instanceof Deno.errors.NotFound
        ? "no context evidence for the session"
        : `context evidence unreadable: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  return parseWorkerContext(text, now);
}
