// Synthetic fixtures only. Builtins that evaluate their arguments (arithmetic, assignments, array
// subscripts) run command substitutions even inside single quotes, so they are `unclassified`
// when any argument text carries one; plain forms stay `read_only`.

import { assertEquals } from "./deps.ts";
import { analyzeCommand } from "../src/audit/classify.ts";

const kinds = (cmd: string) => analyzeCommand(cmd).map((s) => s.cls.kind);

function table(rows: [string, string[]][]) {
  for (const [cmd, want] of rows) assertEquals(kinds(cmd), want, cmd);
}

Deno.test("eval builtins: substitution or subscript text is unclassified", () => {
  table([
    ["let 'a[$(touch /tmp/out)]=1'", ["unclassified"]],
    ["let x=1", ["unclassified"]],
    ["export 'a[$(touch /tmp/out)]=1'", ["unclassified"]],
    ["declare 'a[$(touch /tmp/out)]=1'", ["unclassified"]],
    ["declare -i 'a=b[`touch /tmp/out`]'", ["unclassified"]],
    ["typeset 'a=${b:-x}'", ["unclassified"]],
    ["local 'a=$((1+2))'", ["unclassified"]],
    ["readonly 'a[1]=2'", ["unclassified"]],
    ["unset 'a[$(touch /tmp/out)]'", ["unclassified"]],
    ["unset 'a[1]'", ["unclassified"]],
    ["test 'a[$(touch /tmp/out)]' -eq 1", ["unclassified"]],
    ["test -v 'a[$(touch /tmp/out)]'", ["unclassified"]],
    ["[ -v 'a[$(touch /tmp/out)]' ]", ["unclassified"]],
    ["printf -v 'a[$(touch /tmp/out)]' x", ["unclassified"]],
    ["read 'a[$(touch /tmp/out)]'", ["unclassified"]],
    ["getopts ab 'a[$(touch /tmp/out)]'", ["unclassified"]],
    ["wait -p 'a[$(touch /tmp/out)]'", ["unclassified"]],
    ["hash 'a[$(touch /tmp/out)]'", ["unclassified"]],
  ]);
});

Deno.test("eval builtins: plain forms stay read_only", () => {
  table([
    ["export FOO=bar", ["read_only"]],
    ["declare -p", ["read_only"]],
    ["test -e x", ["read_only"]],
    ["[ -e x ]", ["read_only"]],
    ["unset FOO", ["read_only"]],
    ["shift", ["read_only"]],
    ["exit 0", ["read_only"]],
    ["return", ["read_only"]],
    ["cd dir", ["read_only"]],
    ["printf '%s' hi", ["read_only"]],
  ]);
});
