// A slash command the person typed with arguments is a human turn (bt-rcq.40): the first real
// request arrived as one and RECEIVE missed it because the tag markup made it look like harness.

import { assertEquals } from "./deps.ts";
import { parseLines, slashCommandText } from "../src/audit/transcript.ts";

const at = (s: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, s)).toISOString();
const user = (s: number, content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "user",
    timestamp: at(s),
    isSidechain: false,
    message: { role: "user", content },
    ...extra,
  });

const slash = (name: string, args: string) =>
  `<command-message>${name.slice(1)}</command-message>\n<command-name>${name}</command-name>\n` +
  `<command-args>${args}</command-args>`;

Deno.test("a slash command with arguments is one human turn, kept as `/name args`", () => {
  const p = parseLines([
    // the typed command (origin human, not meta), then the skill body it expands to (meta)
    user(1, slash("/some-skill", "do the thing\nin two lines"), { origin: { kind: "human" } }),
    user(1, [{ type: "text", text: "Base directory for this skill: /x" }], { isMeta: true }),
  ]);
  const human = p.turns.filter((t) => t.harness === null);
  assertEquals(human.length, 1);
  assertEquals(human[0].text, "/some-skill do the thing\nin two lines");
  assertEquals(p.turns.find((t) => t.harness !== null)?.harness, "meta");
});

Deno.test("a slash command without arguments stays harness", () => {
  const p = parseLines([
    user(1, "<command-name>/clear</command-name>"),
    user(
      2,
      "<command-message>x</command-message>\n<command-name>/x</command-name>\n" +
        "<command-args></command-args>",
    ),
    user(
      3,
      "<command-message>x</command-message>\n<command-name>/x</command-name>\n" +
        "<command-args>   </command-args>",
    ),
  ]);
  assertEquals(p.turns.map((t) => t.harness), [
    "tag:command-name",
    "tag:command-message",
    "tag:command-message",
  ]);
});

Deno.test("a slash command that is not from a person is still harness", () => {
  const p = parseLines([
    user(1, slash("/x", "args"), { origin: { kind: "peer" } }),
    user(2, slash("/x", "args"), { isMeta: true }),
    user(3, slash("/x", "args"), { isSidechain: true }),
  ]);
  assertEquals(p.turns.map((t) => t.harness), ["origin:peer", "meta", "sidechain"]);
});

Deno.test("slashCommandText: only a command tag with non-empty args", () => {
  assertEquals(slashCommandText("/x args"), null);
  assertEquals(slashCommandText("<command-name>/x</command-name>"), null);
  assertEquals(
    slashCommandText("<command-name>x</command-name><command-args>a</command-args>"),
    "/x a",
  );
});
