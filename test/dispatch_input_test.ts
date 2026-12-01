// The dispatch part of the L1 input snapshot is what R14 compares between a notify and the first
// `next` after it: a usage reading that crosses a throttle threshold changes the decision, so it
// must change the snapshot (the wake is not empty), while drift inside one verdict must not.
import { assertEquals, assertNotEquals } from "@std/assert";
import {
  DEFAULT_DISPATCH_POLICY,
  type DispatchTask,
  type DispatchView,
  type UsageReading,
} from "../src/dispatch/types.ts";
import { dispatchInput } from "../src/dispatch/view.ts";

const task = (id: string, labels: string[] = []): DispatchTask => ({
  id,
  title: id,
  type: "task",
  status: "Open",
  holder: "none",
  assignee: "",
  labels,
  openBlockers: [],
  chain: [],
});

const usage = (weekShare: number, fiveHourShare = 0.1): UsageReading => ({
  known: true,
  weekShare,
  fiveHourShare,
  observedAt: "2026-12-01T00:00:00Z",
});

const view = (u: UsageReading, queue: DispatchTask[]): DispatchView =>
  ({
    queue,
    workers: [],
    usage: u,
    policy: DEFAULT_DISPATCH_POLICY,
    epicDispatches: {},
    epicResetAt: undefined,
  }) as unknown as DispatchView;

Deno.test("dispatch input: crossing the week threshold changes the snapshot", () => {
  const q = [task("t-1")];
  assertNotEquals(
    JSON.stringify(dispatchInput(view(usage(0.2), q))),
    JSON.stringify(dispatchInput(view(usage(0.95), q))),
  );
});

Deno.test("dispatch input: drift inside the same verdict does not change it", () => {
  const q = [task("t-1")];
  assertEquals(
    JSON.stringify(dispatchInput(view(usage(0.2), q))),
    JSON.stringify(dispatchInput(view(usage(0.3), q))),
  );
});

Deno.test("dispatch input: a user-request task is never in the throttled list", () => {
  const q = [task("t-1", ["request"])];
  assertEquals(
    JSON.stringify(dispatchInput(view(usage(0.2), q))),
    JSON.stringify(dispatchInput(view(usage(0.95), q))),
  );
});
