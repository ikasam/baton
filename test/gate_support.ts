// Shared fixtures for the gate tests.

import { ruleKey } from "../src/rules/key.ts";
import type { GateTemplate } from "../src/gate/template.ts";

export async function sampleTemplate(over: Partial<GateTemplate> = {}): Promise<GateTemplate> {
  const kind = over.kind ?? "reversible_scene";
  const { key_text } = await ruleKey(kind, { scene: "x", n: 1 });
  return {
    decide: "Choose how the report is stored",
    why: "The worker is blocked until the format is fixed",
    effects: ["Store it as JSON", "Store it as text"],
    recommend: { option: "A", reason: "JSON is machine readable" },
    options: ["A", "B"],
    approval: false,
    kind,
    key_text,
    ...over,
  };
}
