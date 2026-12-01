// Synthetic fixtures only. Arithmetic expansion evaluates variable values recursively and runs
// array-subscript substitutions, so an expression naming a variable is unclassified whatever
// program it feeds; a purely numeric expression is unchanged.

import { assertEquals } from "./deps.ts";
import { analyzeCommand } from "../src/audit/classify.ts";

const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);

Deno.test("arithmetic: an expression naming a variable is unclassified", () => {
  const rows = [
    "a='b[$(touch out)]'; echo $((a))",
    "echo $((a+1))",
    "echo $(( a ))",
    'echo "$((a))"',
    "echo $[a]",
    'echo "$[a]"',
    "echo -- $((a))",
    "ls -- $((a))",
    "((a))",
    "((a=1)); echo done",
    "echo $(( $x + 1 ))",
  ];
  for (const cmd of rows) {
    assertEquals(kinds(cmd).includes("unclassified"), true, cmd);
  }
});

Deno.test("arithmetic: a purely numeric expression is unchanged", () => {
  const rows: [string, string[]][] = [
    ["echo $((1+2))", ["read_only"]],
    ["echo $(( 3 * 4 ))", ["read_only"]],
    ["echo -- $((1+2))", ["read_only"]],
    ["cat $((1+2))", ["unclassified"]],
  ];
  for (const [cmd, want] of rows) assertEquals(kinds(cmd), want, cmd);
});
