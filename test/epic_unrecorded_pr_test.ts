// bt-rcq.43: a closed child that recorded no PR (no `external_ref`, no `no-pr` label) is a PR nobody
// read, so CLOSE_EPIC is not offered on it. Found live in request bt-o35: three children closed
// with their PR URL only in a comment, and `next` offered CLOSE_EPIC while the last PR was open.

import { assertEquals } from "./deps.ts";
import { epicVerdict } from "../src/epic/model.ts";
import { readEpicFacts } from "../src/epic/facts.ts";
import type { PrPort } from "../src/epic/facts.ts";
import type { ChildInfo, TaskStore } from "../src/store/port.ts";

const kid = (id: string, o: Partial<ChildInfo> = {}): ChildInfo => ({
  id,
  status: "closed",
  closed: true,
  planned: true,
  blockers: [],
  assignee: "w1",
  labels: ["baton"],
  ...o,
});

const storeOf = (kids: ChildInfo[]) =>
  ({ listChildren: () => Promise.resolve(kids) }) as unknown as TaskStore;

const PR = (n: number) => `https://github.com/o/r/pull/${n}`;
const prs = (states: Record<string, "merged" | "open" | "closed_unmerged">): PrPort => ({
  state: (url) => Promise.resolve(states[url] ?? "unknown"),
});

async function verdict(kids: ChildInfo[], pr?: PrPort) {
  const facts = await readEpicFacts({ store: storeOf(kids), events: [], pr }, "E");
  return epicVerdict("E", facts);
}

Deno.test("closed children with no recorded PR do not allow CLOSE_EPIC: WAIT no_pr:<first such child>", async () => {
  // the bt-o35 shape: every child closed, none recorded a ref
  const v = await verdict([kid("E.1"), kid("E.2"), kid("E.3")]);
  assertEquals(v, { kind: "wait", source: "no_pr:E.1" });
  // the first one that records something is skipped; the next unrecorded one holds it
  const w = await verdict(
    [kid("E.1", { externalRef: PR(1) }), kid("E.2"), kid("E.3")],
    prs({ [PR(1)]: "merged" }),
  );
  assertEquals(w, { kind: "wait", source: "no_pr:E.2" });
});

Deno.test("a recorded ref is read: an open PR holds the EPIC, a merged one lets it close", async () => {
  const kids = [
    kid("E.1", { externalRef: PR(1) }),
    kid("E.2", { externalRef: PR(2) }),
    kid("E.3", { externalRef: PR(3) }),
  ];
  // the live case: #3 is not merged yet
  assertEquals(
    await verdict(kids, prs({ [PR(1)]: "merged", [PR(2)]: "merged", [PR(3)]: "open" })),
    { kind: "wait", source: "pr:3" },
  );
  assertEquals(
    await verdict(kids, prs({ [PR(1)]: "merged", [PR(2)]: "merged", [PR(3)]: "merged" })),
    { kind: "close" },
  );
  // closed without merging: the owner must look
  assertEquals(
    await verdict(kids, prs({ [PR(1)]: "merged", [PR(2)]: "closed_unmerged", [PR(3)]: "merged" })),
    { kind: "wait", source: "pr_closed:2" },
  );
});

Deno.test("a `no-pr` label, a non-PR ref (a Jira key) or a whitespace-only ref: marked or recorded vs nothing", async () => {
  // recorded on purpose: the label, or a ref that is not a PR
  assertEquals(
    await verdict([
      kid("E.1", { labels: ["baton", "no-pr"] }),
      kid("E.2", { externalRef: "ABC-124" }),
    ]),
    { kind: "close" },
  );
  // a ref that is only whitespace records nothing
  assertEquals(await verdict([kid("E.1", { externalRef: "   " })]), {
    kind: "wait",
    source: "no_pr:E.1",
  });
  // a store that lists no labels at all cannot show `no-pr`: the child stays unrecorded
  assertEquals(await verdict([kid("E.1", { labels: undefined })]), {
    kind: "wait",
    source: "no_pr:E.1",
  });
});

Deno.test("an open child still holds the EPIC first (task:<id>), before any no_pr", async () => {
  const v = await verdict([kid("E.1"), kid("E.2", { status: "open", closed: false })]);
  assertEquals(v, { kind: "wait", source: "task:E.2" });
});
