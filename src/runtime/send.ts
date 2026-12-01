// The adapter-independent send protocol (spec §3.1 `send`, §3.3). It is a
// function over a state reader and a deliver primitive; the clock is injected
// (`sleep`), so a test never waits and the schedule is data.
//
// Rules:
//  - deliver only when `state` reads `idle` twice in a row, one `confirmGapMs`
//    apart;
//  - `starting`, `working` and `unknown` are not ready: wait out the next
//    back-off step and read again; after the last step the result is
//    `busy_timeout` (`unknown` never leads to a send);
//  - `dialog` returns `dialog` at once and sends nothing;
//  - `absent` and `exited` return `gone`.

import type { RuntimeState, SendResult } from "./port.ts";

export interface SendDeps {
  state(): Promise<RuntimeState>;
  /** The adapter's primitive. It may still see a dialog or a vanished session. */
  deliver(): Promise<"delivered" | "dialog" | "gone">;
  sleep(ms: number): Promise<void>;
}

export interface SendPolicy {
  /** Wait before each further attempt; its length bounds the attempts (length + 1). */
  backoffMs: readonly number[];
  /** Wait between the two idle reads. */
  confirmGapMs: number;
}

/** 3 retries (spec §3.3: "at most 3 times"), growing waits. */
export const DEFAULT_SEND_POLICY: SendPolicy = {
  backoffMs: [2_000, 5_000, 15_000],
  confirmGapMs: 500,
};

type Verdict = "ready" | "wait" | "dialog" | "gone";

function verdict(s: RuntimeState): Verdict {
  switch (s) {
    case "idle":
      return "ready";
    case "dialog":
      return "dialog";
    case "absent":
    case "exited":
      return "gone";
    case "starting":
    case "working":
    case "unknown":
      return "wait";
  }
}

/** One attempt: `ready` only when two reads in a row say idle. */
async function attempt(deps: SendDeps, policy: SendPolicy): Promise<Verdict> {
  const first = verdict(await deps.state());
  if (first !== "ready") return first;
  await deps.sleep(policy.confirmGapMs);
  return verdict(await deps.state());
}

export async function sendProtocol(
  deps: SendDeps,
  policy: SendPolicy = DEFAULT_SEND_POLICY,
): Promise<SendResult> {
  for (let i = 0; i <= policy.backoffMs.length; i++) {
    const v = await attempt(deps, policy);
    if (v === "dialog") return "dialog";
    if (v === "gone") return "gone";
    if (v === "ready") return await deps.deliver();
    if (i < policy.backoffMs.length) await deps.sleep(policy.backoffMs[i]);
  }
  return "busy_timeout";
}

/** Limits on a prompt file (the text travels as one argv string). */
export const MAX_PROMPT_BYTES = 120_000;

/** Read a prompt file; throws with a reason (never the content) when unusable. */
export async function readPrompt(path: string): Promise<string> {
  let raw: Uint8Array;
  try {
    raw = await Deno.readFile(path);
  } catch (e) {
    throw new Error(`cannot read prompt file ${path}: ${(e as Error).name}`);
  }
  if (raw.length > MAX_PROMPT_BYTES) {
    throw new Error(`prompt file ${path} is larger than ${MAX_PROMPT_BYTES} bytes`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new Error(`prompt file ${path} is not UTF-8`);
  }
  if (!text.trim()) throw new Error(`prompt file ${path} is empty`);
  if (text.includes("\0")) throw new Error(`prompt file ${path} contains a NUL byte`);
  if (text.trimStart().startsWith("-")) {
    // a CLI could read a leading '-' as an option
    throw new Error(`prompt file ${path}: the text must not start with '-'`);
  }
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}
