// Synthetic fixtures only. `${...}` forms that evaluate a subscript, offset or indirection can run
// substitutions stored in variable values; loader and hook variables in the env prefix make any
// program run code the reader cannot see.

import { assertEquals } from "./deps.ts";
import { analyzeCommand } from "../src/audit/classify.ts";

const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);

Deno.test("brace expansion: evaluated subscripts, offsets and indirection are unclassified", () => {
  const rows = [
    "a='b[$(touch out)]'; v=ok; echo ${v[a]}",
    'echo "${v[a]}"',
    "echo ${v[$i]}",
    "echo ${#v[a]}",
    "echo ${!n}",
    'echo "${!n}"',
    "echo ${v:a}",
    "echo ${v:0:n}",
    "echo ${v:$o:2}",
    "echo ${v@P}",
    "ls -- ${v[a]}",
  ];
  for (const cmd of rows) {
    assertEquals(kinds(cmd).includes("unclassified"), true, cmd);
  }
});

Deno.test("brace expansion: plain, default and numeric forms are unchanged", () => {
  const rows = [
    "echo ${x}",
    "echo ${x:-default}",
    "echo ${x:=lit}",
    "echo ${#x}",
    "echo ${v[1]}",
    "echo ${v[@]}",
    "echo ${!v[@]}",
    "echo ${x:1:2}",
    "echo ${x: -1}",
    'echo "${x:-d}"',
  ];
  for (const cmd of rows) assertEquals(kinds(cmd), ["read_only"], cmd);
});

Deno.test("env prefix: loader and hook variables make any program unclassified", () => {
  const rows: [string, string[]][] = [
    ["LD_PRELOAD=./p.so cat input.txt", ["unclassified"]],
    ["LD_LIBRARY_PATH=. ls", ["unclassified"]],
    ["LD_AUDIT=./a.so cat x", ["unclassified"]],
    ["DYLD_INSERT_LIBRARIES=./p.dylib cat x", ["unclassified"]],
    ["GCONV_PATH=. cat x", ["unclassified"]],
    ["NODE_OPTIONS=--require=./p.js cat x", ["unclassified"]],
    ["PYTHONSTARTUP=./s.py cat x", ["unclassified"]],
    ["PERL5OPT=-Mx cat x", ["unclassified"]],
    ["RUBYOPT=-rx cat x", ["unclassified"]],
    ["BASH_ENV=./e cat x", ["unclassified"]],
    ["ENV=./e cat x", ["unclassified"]],
    ["PROMPT_COMMAND=id cat x", ["unclassified"]],
    ["GIT_PAGER=less cat x", ["unclassified"]],
    ["PAGER=less cat x", ["unclassified"]],
    ["EDITOR=vi cat x", ["unclassified"]],
    ["LESSOPEN=x cat x", ["unclassified"]],
    ["LESSCLOSE=x cat x", ["unclassified"]],
    ["env LD_PRELOAD=./p.so cat x", ["unclassified"]],
    ["command env LD_PRELOAD=./p.so cat x", ["unclassified"]],
    ["nice env NODE_OPTIONS=x cat x", ["unclassified"]],
    ["FOO=bar cat x", ["read_only"]],
    ["env FOO=bar cat x", ["read_only"]],
  ];
  for (const [cmd, want] of rows) assertEquals(kinds(cmd), want, cmd);
});
