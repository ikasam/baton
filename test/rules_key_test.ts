import { assert, assertEquals, assertRejects } from "./deps.ts";
import { ruleKey } from "../src/rules/key.ts";
import { type Kind, KIND_TABLE, kindOf, ladderSteps } from "../src/rules/kinds.ts";

Deno.test("key: field order does not matter; any field or kind change changes the key", async () => {
  const a = await ruleKey("tool_approval", { tool: "Bash", cmd: "ls", n: 1 });
  const b = await ruleKey("tool_approval", { n: 1, cmd: "ls", tool: "Bash" });
  assertEquals(a, b);
  assert(/^[0-9a-f]{64}$/.test(a.key));
  assertEquals(a.key_text, '{"kind":"tool_approval","scene":{"cmd":"ls","n":1,"tool":"Bash"}}');
  const other = [
    await ruleKey("tool_approval", { tool: "Bash", cmd: "ls ", n: 1 }),
    await ruleKey("tool_approval", { tool: "Bash", cmd: "ls" }),
    await ruleKey("tool_approval", { tool: "Bash", cmd: "ls", n: "1" }),
    await ruleKey("push_approval", { tool: "Bash", cmd: "ls", n: 1 }),
  ];
  for (const o of other) assert(o.key !== a.key, o.key_text);
});

Deno.test("key: only flat primitive fields; an empty kind name is refused", async () => {
  await assertRejects(() => ruleKey("x", { a: { b: 1 } as never }), Error, "must be");
  await assertRejects(() => ruleKey("x", { a: undefined as never }), Error, "must be");
  await assertRejects(() => ruleKey("x", { a: NaN }), Error, "must be");
  await assertRejects(() => ruleKey("", {}), Error, "kind name");
});

Deno.test("kinds: table values, unknown name fails closed to Irreversible", () => {
  assertEquals(kindOf("tool_approval"), "Approval");
  assertEquals(kindOf("merge_approval"), "Approval");
  assertEquals(kindOf("receive_classification"), "LowRisk");
  assertEquals(kindOf("reversible_scene"), "Reversible");
  assertEquals(kindOf("never_heard_of_it"), "Irreversible");
  assertEquals(kindOf(""), "Irreversible");
  assertEquals(kindOf("toString"), "Irreversible", "no inherited property is a kind");
  assertEquals(kindOf("__proto__"), "Irreversible");
});

Deno.test("ladder: Approval and Irreversible never reach Jev or the LLM step", () => {
  const kinds: Kind[] = ["Approval", "Irreversible", "LowRisk", "Reversible"];
  for (const jev of [true, false]) {
    for (const k of kinds) {
      const steps = ladderSteps(k, jev);
      assertEquals(steps.at(-1), "gate", `${k} ends at the human gate`);
      if (k === "Approval" || k === "Irreversible") {
        assert(!steps.includes("jev") && !steps.includes("llm"), `${k} jev=${jev}`);
      }
    }
  }
  // the whole table, by name, and an unknown name
  for (const name of [...Object.keys(KIND_TABLE), "unknown_decision"]) {
    const k = kindOf(name);
    for (const jev of [true, false]) {
      const steps = ladderSteps(k, jev);
      if (k === "Approval" || k === "Irreversible") {
        assert(!steps.includes("jev") && !steps.includes("llm"), name);
      }
    }
  }
  assertEquals(ladderSteps("Approval", true), ["check", "gate"]);
  assertEquals(ladderSteps("Irreversible", true), ["gate"]);
  assertEquals(ladderSteps("LowRisk", true), ["jev", "llm", "gate"]);
  assertEquals(ladderSteps("LowRisk", false), ["llm", "gate"]);
  assertEquals(ladderSteps("Reversible", true), ["llm", "gate"]);
  assertEquals(ladderSteps(kindOf("unknown_decision"), true), ["gate"]);
});
