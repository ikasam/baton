import { assertEquals } from "./deps.ts";
import type { RuntimeState, SendResult } from "../src/runtime/port.ts";
import { DEFAULT_SEND_POLICY, sendProtocol } from "../src/runtime/send.ts";

type S = RuntimeState;

/** A fake runtime: `states` is read one per `state()` call; the last one repeats. */
function run(states: S[], deliverTo: "delivered" | "dialog" | "gone" = "delivered") {
  let i = 0;
  const log: string[] = [];
  const deps = {
    state: () => {
      const s = states[Math.min(i, states.length - 1)];
      i++;
      log.push(`state:${s}`);
      return Promise.resolve(s);
    },
    deliver: () => {
      log.push("deliver");
      return Promise.resolve(deliverTo);
    },
    sleep: (ms: number) => {
      log.push(`sleep:${ms}`);
      return Promise.resolve();
    },
  };
  return { deps, log };
}

const policy = { backoffMs: [100, 200, 400], confirmGapMs: 10 };

const cases: { name: string; states: S[]; want: SendResult; sent: boolean }[] = [
  { name: "idle twice delivers", states: ["idle", "idle"], want: "delivered", sent: true },
  {
    name: "busy then idle twice delivers",
    states: ["working", "working", "idle", "idle"],
    want: "delivered",
    sent: true,
  },
  {
    name: "starting is waited out",
    states: ["starting", "idle", "idle"],
    want: "delivered",
    sent: true,
  },
  {
    name: "flapping idle (idle, working, ...) never confirms",
    states: ["idle", "working", "idle", "working", "idle", "working", "idle", "working"],
    want: "busy_timeout",
    sent: false,
  },
  {
    name: "flapping then settles",
    states: ["idle", "working", "idle", "idle"],
    want: "delivered",
    sent: true,
  },
  { name: "always busy times out", states: ["working"], want: "busy_timeout", sent: false },
  { name: "dialog is returned without sending", states: ["dialog"], want: "dialog", sent: false },
  {
    name: "dialog on the confirming read",
    states: ["idle", "dialog"],
    want: "dialog",
    sent: false,
  },
  { name: "absent is gone", states: ["absent"], want: "gone", sent: false },
  { name: "exited is gone", states: ["exited"], want: "gone", sent: false },
  { name: "gone on the confirming read", states: ["idle", "absent"], want: "gone", sent: false },
  { name: "unknown never sends", states: ["unknown"], want: "busy_timeout", sent: false },
  {
    name: "unknown then idle twice",
    states: ["unknown", "idle", "idle"],
    want: "delivered",
    sent: true,
  },
];

for (const c of cases) {
  Deno.test(`send: ${c.name}`, async () => {
    const { deps, log } = run(c.states);
    assertEquals(await sendProtocol(deps, policy), c.want);
    assertEquals(log.includes("deliver"), c.sent);
  });
}

Deno.test("send: the back-off schedule is the policy, bounded, with no sleep after the last attempt", async () => {
  const { deps, log } = run(["working"]);
  assertEquals(await sendProtocol(deps, policy), "busy_timeout");
  assertEquals(log.filter((l) => l.startsWith("sleep")), ["sleep:100", "sleep:200", "sleep:400"]);
  assertEquals(log.filter((l) => l.startsWith("state")).length, 4);
  assertEquals(log.at(-1), "state:working");
});

Deno.test("send: idle is confirmed one gap apart before delivering", async () => {
  const { deps, log } = run(["idle", "idle"]);
  await sendProtocol(deps, policy);
  assertEquals(log, ["state:idle", "sleep:10", "state:idle", "deliver"]);
});

Deno.test("send: the primitive's own dialog / gone is passed through", async () => {
  assertEquals(await sendProtocol(run(["idle"], "dialog").deps, policy), "dialog");
  assertEquals(await sendProtocol(run(["idle"], "gone").deps, policy), "gone");
});

Deno.test("send: the default policy is 3 retries", () => {
  assertEquals(DEFAULT_SEND_POLICY.backoffMs.length, 3);
});
