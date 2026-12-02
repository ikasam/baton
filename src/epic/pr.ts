// The default PrPort: `gh pr view <url> --json state,mergedAt`. The runner is injected; tests never
// need `gh`. Any failure (no gh, no network, a bad answer, a timeout) is `unknown`, which never
// allows CLOSE_EPIC.

import type { PrPort } from "./facts.ts";
import { parsePrUrl, type PrState } from "./model.ts";

export type GhRunner = (args: string[]) => Promise<{ code: number; stdout: string }>;

/** One `gh` call; the reads of all PRs run in parallel under one overall deadline (facts.ts). */
const GH_TIMEOUT_MS = 10_000;

/** Runs `gh` with the real environment (it needs its own authentication), no stdin, bounded. */
export const defaultGhRunner: GhRunner = async (args) => {
  const out = await new Deno.Command("gh", {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
    signal: AbortSignal.timeout(GH_TIMEOUT_MS),
  }).output();
  return { code: out.code, stdout: new TextDecoder().decode(out.stdout) };
};

/** `state` / `mergedAt` of `gh pr view --json` -> a PrState (anything unexpected is unknown). */
export function parsePrView(stdout: string): PrState {
  try {
    const o: unknown = JSON.parse(stdout);
    if (typeof o !== "object" || o === null) return "unknown";
    const { state, mergedAt } = o as { state?: unknown; mergedAt?: unknown };
    if (state === "MERGED") return "merged";
    if (state === "OPEN") return "open";
    if (state === "CLOSED") {
      // a closed PR is merged only when it says when (`mergedAt`); a missing field is unknown
      if (mergedAt === null) return "closed_unmerged";
      if (typeof mergedAt === "string" && mergedAt) return "merged";
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

export function ghPrPort(run: GhRunner = defaultGhRunner): PrPort {
  return {
    async state(url) {
      // the URL is an argument, never a shell word; and only a strict PR URL is ever asked about
      if (!parsePrUrl(url)) return "unknown";
      try {
        const r = await run(["pr", "view", url, "--json", "state,mergedAt"]);
        return r.code === 0 ? parsePrView(r.stdout) : "unknown";
      } catch {
        return "unknown";
      }
    },
  };
}
