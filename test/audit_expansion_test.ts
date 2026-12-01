// Synthetic fixtures only. A word the shell expands (parameter, command or arithmetic expansion,
// glob, brace list, tilde) in an option position may be an option, so a flag-sensitive program with
// one is never read_only; after `--`, or for programs whose verdict ignores options, it is.

import { assertEquals } from "./deps.ts";
import { analyzeCommand } from "../src/audit/classify.ts";

const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);

Deno.test("expansion: unknown words in option position make flag-sensitive programs unclassified", () => {
  const rows: [string, string[]][] = [
    ["opts=--pre=./pre; rg $opts needle input.txt", ["unclassified"]],
    ["rg $opts needle", ["unclassified"]],
    ["rg ${opts} needle", ["unclassified"]],
    ["git log $ref", ["unclassified"]],
    ["ls $dir", ["unclassified"]],
    ['cat "$f"', ["unclassified"]],
    ["sort $x", ["unclassified"]],
    ["cat $(echo a)", ["unclassified", "read_only"]],
    ["cat `echo a`", ["unclassified", "read_only"]],
    ["cat $((1+2))", ["unclassified"]],
    ["ls *.ts", ["unclassified"]],
    ["ls {a,b}", ["unclassified"]],
    ["ls ~/x", ["unclassified"]],
    ["rg -- $x $y; rg $z -- a", ["read_only", "unclassified"]],
  ];
  for (const [cmd, want] of rows) assertEquals(kinds(cmd), want, cmd);
});

Deno.test("expansion: plain operands and option-blind programs stay read_only", () => {
  const rows: [string, string[]][] = [
    ["echo $x", ["read_only"]],
    ["printf '%s' $x", ["read_only"]],
    ["rg -- $x", ["read_only"]],
    ['ls -- "$d"', ["read_only"]],
    ["cd $d", ["read_only"]],
    ["pwd", ["read_only"]],
    ["ls -la src", ["read_only"]],
    ["cat 'a$b' \\$c", ["read_only"]],
    ["git log --oneline", ["read_only"]],
    ["rg 'a*' file", ["read_only"]],
  ];
  for (const [cmd, want] of rows) assertEquals(kinds(cmd), want, cmd);
});
