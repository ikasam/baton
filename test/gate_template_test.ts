// The gate template: each validation rule, the file parser and the renderer (pure, no bd).

import { assert, assertEquals } from "./deps.ts";
import { sampleTemplate } from "./gate_support.ts";
import {
  forbiddenReason,
  parseGateFile,
  renderGate,
  templateSha256,
  validateGateTemplate,
} from "../src/gate/template.ts";

async function errorsOf(over: Record<string, unknown>): Promise<string[]> {
  const r = await validateGateTemplate({ ...(await sampleTemplate()), ...over });
  assert(!r.ok, "expected the template to be refused");
  return r.ok ? [] : r.errors;
}

const has = (errs: string[], part: string) =>
  assert(errs.some((e) => e.includes(part)), `${part} in ${JSON.stringify(errs)}`);

Deno.test("gate template: a good template is accepted and normalised", async () => {
  const r = await validateGateTemplate({ ...(await sampleTemplate()), decide: "  Pick one  " });
  assert(r.ok);
  assertEquals(r.template.decide, "Pick one");
});

Deno.test("gate template: types, empty and over-long fields", async () => {
  has(await errorsOf({ decide: 3 }), "decide must be a string");
  has(await errorsOf({ decide: "   " }), "decide is empty");
  has(await errorsOf({ decide: "x".repeat(301) }), "decide is longer");
  has(await errorsOf({ why: "y".repeat(601) }), "why is longer");
  has(await errorsOf({ decide: "a\nb" }), "one line");
  has(await errorsOf({ decide: "a\u0000b" }), "control");
  has(await errorsOf({ extra: 1 }), "unknown field extra");
  has(await errorsOf({ approval: "yes" }), "approval must be a boolean");
  has(await errorsOf({ effects: "no" }), "effects must be an array");
  has(await errorsOf({ effects: ["one", 2] }), "effects[1]");
  has(await errorsOf({ effects: ["x".repeat(301), "ok"] }), "effects[0] is longer");
  has(await errorsOf({ recommend: { option: "A", reason: "r".repeat(301) } }), "recommend.reason");
  const ok = await validateGateTemplate({ ...(await sampleTemplate()), why: "line1\nline2" });
  assert(ok.ok, "why may span lines");
  assert(!(await validateGateTemplate("nope")).ok);
  assert(!(await validateGateTemplate(null)).ok);
  assert(!(await validateGateTemplate([])).ok);
});

Deno.test("gate template: option tokens", async () => {
  has(await errorsOf({ options: ["A", "A"], effects: ["x", "y"] }), "unique");
  has(await errorsOf({ options: ["A"], effects: ["x"] }), "A, B");
  has(await errorsOf({ options: ["B", "A"] }), "A, B");
  has(await errorsOf({ options: ["A", "C"] }), "A, B");
  has(await errorsOf({ options: ["a", "b"] }), "A, B");
  has(await errorsOf({ options: "A,B" }), "options must be an array");
  has(await errorsOf({ options: ["A", 2] }), "options must be an array");
  const nine = ["A", "B", "C", "D", "E", "F", "G", "H", "I"];
  has(await errorsOf({ options: nine, effects: nine }), "A, B");
  const eight = nine.slice(0, 8);
  const r = await validateGateTemplate({
    ...(await sampleTemplate()),
    options: eight,
    effects: eight,
    recommend: { option: "H", reason: "r" },
  });
  assert(r.ok);
});

Deno.test("gate template: effects and recommend line up with the options", async () => {
  has(await errorsOf({ effects: ["only one"] }), "one entry per option");
  has(await errorsOf({ effects: ["a", "b", "c"] }), "one entry per option");
  has(await errorsOf({ recommend: { option: "C", reason: "r" } }), "recommend.option");
  has(await errorsOf({ recommend: "A" }), "recommend must be an object");
  has(await errorsOf({ recommend: { option: "A", reason: "" } }), "recommend.reason is empty");
  has(await errorsOf({ recommend: { option: "A", reason: "r", x: 1 } }), "recommend.x");
});

Deno.test("gate template: an approval gate uses exactly approve and reject", async () => {
  const ap = await sampleTemplate({
    kind: "merge_approval",
    approval: true,
    options: ["approve", "reject"],
    recommend: { option: "approve", reason: "checks passed" },
  });
  assert((await validateGateTemplate(ap)).ok);
  has(await errorsOf({ ...ap, options: ["reject", "approve"] }), "exactly");
  has(
    await errorsOf({ ...ap, options: ["approve", "reject", "defer"], effects: ["a", "b", "c"] }),
    "exactly",
  );
  has(
    await errorsOf({ ...ap, options: ["A", "B"], recommend: { option: "A", reason: "r" } }),
    "exactly",
  );
  // a non-approval gate may not use the approval tokens
  has(
    await errorsOf({
      options: ["approve", "reject"],
      recommend: { option: "approve", reason: "r" },
    }),
    "A, B",
  );
  // an approval kind must be an approval gate
  has(await errorsOf({ kind: "merge_approval" }), "approval kind");
});

Deno.test("gate template: kind and key text", async () => {
  has(await errorsOf({ kind: "Bad Kind" }), "kind must be");
  has(await errorsOf({ key_text: "not json" }), "key_text is not valid JSON");
  has(await errorsOf({ key_text: '{"kind":"other","scene":{}}' }), "differs from kind");
  has(
    await errorsOf({ key_text: '{"scene":{"n":1,"a":2},"kind":"reversible_scene"}' }),
    "canonical",
  );
  has(await errorsOf({ key_text: '"x"' }), "key_text must be");
  has(await errorsOf({ key_text: "k".repeat(1001) }), "key_text is longer");
});

Deno.test("gate template: local paths and secrets are refused in every field", async () => {
  const slash = (...p: string[]) => ["", ...p].join("/");
  const bad = [
    "see " + slash("Users", "someone", "work"),
    "see " + slash("home", "someone", "file"),
    "token sk-abcdefghijklmnopqrstuvwx",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "AKIAABCDEFGHIJKLMNOP",
    "password=hunter22xx",
    '"api_key": "abcdef123456"',
    "Authorization: Bearer abcdefghijklmnop1234",
    "-----BEGIN RSA PRIVATE KEY-----",
    "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.abcdEFGH",
    "ZXhhbXBsZXNlY3JldGV4YW1wbGVzZWNyZXRleGFtcGxlc2VjcmV0",
  ];
  for (const text of bad) {
    assert(forbiddenReason(text) !== undefined, text);
    for (const field of ["decide", "why", "recommend"]) {
      const over = field === "recommend"
        ? { recommend: { option: "A", reason: text } }
        : { [field]: text };
      assert((await errorsOf(over)).length > 0, `${field}: ${text}`);
    }
    assert((await errorsOf({ effects: [text, "ok"] })).length > 0);
  }
  assertEquals(forbiddenReason("a git id 0123456789abcdef0123456789abcdef01234567"), undefined);
  assertEquals(forbiddenReason("use the secret handshake"), undefined);
});

Deno.test("gate template: parseGateFile", async () => {
  const t = await sampleTemplate();
  const ok = await parseGateFile(JSON.stringify(t));
  assert(ok.ok);
  assert(!(await parseGateFile("{nope")).ok);
  assert(!(await parseGateFile("[1]")).ok);
  // the four parts only, the fixed fields come from the ASK action
  const { decide, why, effects, recommend } = t;
  const fixed = { options: t.options, approval: t.approval, kind: t.kind, key_text: t.key_text };
  const parts = await parseGateFile(JSON.stringify({ decide, why, effects, recommend }), fixed);
  assert(parts.ok);
  assertEquals(parts.template, t);
  // a file that restates a fixed field differently is refused
  const clash = await parseGateFile(JSON.stringify({ ...t, options: ["A", "B", "C"] }), fixed);
  assert(!clash.ok);
  // without the fixed fields a partial file is refused
  assert(!(await parseGateFile(JSON.stringify({ decide, why, effects, recommend }))).ok);
});

Deno.test("gate template: renderer prints the four parts and the tokens; the hash is stable", async () => {
  const t = await sampleTemplate();
  const text = renderGate(t, "t-1");
  for (
    const part of [
      "GATE t-1",
      "Decision: Choose",
      "Why now:",
      "  A: Store it as JSON",
      "  B: Store it as text",
      "Recommended: A (JSON is machine readable)",
      "Answer with one of: A, B",
    ]
  ) {
    assert(text.includes(part), part);
  }
  assertEquals(await templateSha256(t), await templateSha256({ ...t }));
  assert((await templateSha256(t)) !== (await templateSha256({ ...t, why: "other" })));
});
