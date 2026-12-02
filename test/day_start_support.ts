// Helpers of the day start / return tests (child 7, PR B): drive the machine the way an agent does
// (`baton next` as a NEW orchestrator session, run the printed line) on top of the day-end helpers.

import { assert, assertEquals } from "./deps.ts";
import { lastJson } from "./dispatch_support.ts";
import type { D } from "./day_support.ts";

/** `baton next --as orchestrator --session <session>`. */
export async function nextAs(d: D, session: string) {
  const r = await d.h.cli("next", "--as", "orchestrator", "--session", session);
  assertEquals(r.code, 0, r.errs.join("\n"));
  return { head: r.lines[0], p: lastJson(r.lines), lines: r.lines, errs: r.errs };
}

/** The session's next must be `RUN day:<step>`; the printed line is run; it must succeed. */
export async function runAs(d: D, session: string, step: string) {
  const r = await nextAs(d, session);
  assert(r.head.startsWith(`ACTION RUN day:${step}`), `${step}: ${r.head}`);
  const out = await d.runLine(r.p);
  assertEquals(out.code, 0, `${step}: ${out.errs.join("\n")}`);
  return { r, out };
}

/** A day end with whatever workers exist: RECEIVE, E1-E8 (the tick drives E3). */
export async function dayEnd(d: D, turn = "turn-de", minute = 1) {
  await d.receive("day_end", turn, minute);
  await d.runStepNext("e1");
  await d.runStepNext("e2");
  await d.tick();
  assertEquals((await d.day()).phase, "E5");
  for (const s of ["e5", "e6", "e7", "e8"]) await d.runStepNext(s);
  assertEquals((await d.day()).phase, "Off");
}

/** Runs the day start / return steps as `session` until the machine is running; returns the steps. */
export async function runToRunning(d: D, session: string, limit = 60): Promise<string[]> {
  const steps: string[] = [];
  for (let i = 0; i < limit; i++) {
    const day = await d.day();
    if (day.phase === "Running") return steps;
    const r = await nextAs(d, session);
    const m = /^ACTION RUN day:(s\d+)/.exec(r.head);
    assert(m, `expected a day-start step, got ${r.head}`);
    const out = await d.runLine(r.p);
    assertEquals(out.code, 0, `${m[1]}: ${out.errs.join("\n")}`);
    steps.push(m[1]);
  }
  throw new Error("the machine did not reach running");
}
