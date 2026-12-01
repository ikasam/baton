// Reading an agent's screen text: the input box and an open confirmation dialog.
// Ported from the current pane_read script, as code with tests on fixtures.
//
// The agent's input box is the block between the last two horizontal rules and
// starts with `❯`. Its text is almost always the agent's placeholder (a
// suggested next prompt), never an unsent instruction, so it is dropped before
// the screen is judged. A dialog is recognised by numbered options ("1. Yes",
// "2. No") outside an input box.

const WS = String.raw`[ \t\f\v ]`;
// A rule is eight or more "─", with only whitespace and U+FFFD (a garbled "─")
// around them; Claude Code may close the top rule with the agent's label.
const RULE_WS = String.raw`[ \t\f\v �]*`;
const RULE = new RegExp(
  `^${RULE_WS}(?:─${RULE_WS}){8,}(?:${WS}[^─\\n]*\\S${WS}+─+${RULE_WS})?$`,
);
const OPTION = new RegExp(String.raw`^${WS}*(?:❯${WS}*)?(\d+)\.${WS}+\S`);

export const OMITTED = "❯ (input box omitted)";

const isRule = (line: string) => RULE.test(line);
const startsWithPrompt = (s: string) => s.trimStart().startsWith("❯");

function ruleIndexes(lines: string[]): number[] {
  const out: number[] = [];
  lines.forEach((line, i) => isRule(line) && out.push(i));
  return out;
}

/** The text with the input box replaced by one line, and whether a box was found. */
export function stripInputBox(text: string): [string, boolean] {
  const lines = text.split("\n");
  const rules = ruleIndexes(lines);
  if (rules.length < 2) return [text, false];
  const top = rules.at(-2)!, bottom = rules.at(-1)!;
  const body = lines.slice(top + 1, bottom);
  if (!body.length || !startsWithPrompt(body[0])) return [text, false];
  return [[...lines.slice(0, top + 1), OMITTED, ...lines.slice(bottom)].join("\n"), true];
}

/** [start, end) of the open dialog's lines, or null. */
function dialogBounds(lines: string[]): [number, number] | null {
  const rules = ruleIndexes(lines);
  const spans: [number, number][] = [];
  if (rules.length) spans.push([rules.at(-1)! + 1, lines.length]);
  if (rules.length >= 2) spans.push([rules.at(-2)! + 1, rules.at(-1)!]);
  for (const [start, stop] of spans) {
    let end = stop;
    while (end > start && !lines[end - 1].trim()) end--;
    const span = lines.slice(start, end);
    const first = span.find((line) => line.trim()) ?? "";
    if (startsWithPrompt(first)) continue; // an input box, even a numbered multi-line prompt
    const numbers = new Set(
      span.map((line) => OPTION.exec(line)?.[1]).filter((n) => n !== undefined),
    );
    // A dialog offers at least "1." and "2."; a lone "1. ..." is typed text.
    if (numbers.has("1") && numbers.has("2")) return [start, end];
  }
  return null;
}

/** The lines inside the open confirmation dialog, or [] when none is open. */
export function dialogLines(text: string): string[] {
  const lines = text.split("\n");
  const b = dialogBounds(lines);
  return b ? lines.slice(b[0], b[1]) : [];
}

/** Collapse whitespace runs, so wrapped lines compare equal. */
export const squash = (text: string) => text.split(/\s+/).filter(Boolean).join(" ");

/**
 * Whether `expect` shows on the screen as received text. Text only sitting in the
 * input box, or inside an open dialog, does not count.
 */
export function containsExpected(text: string, expect: string): boolean {
  const [shown, found] = stripInputBox(text);
  let lines = shown.split("\n");
  if (found) return squash(shown).includes(squash(expect));
  const bounds = dialogBounds(lines);
  if (bounds) lines = lines.slice(0, bounds[0]);
  else {
    const rules = ruleIndexes(lines);
    if (rules.length && startsWithPrompt(lines.slice(rules.at(-1)! + 1).join(""))) {
      lines = lines.slice(0, rules.at(-1)!);
    }
  }
  return squash(lines.join("\n")).includes(squash(expect));
}
