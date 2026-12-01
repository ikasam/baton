// Decision kinds (spec §3.5, spec/routing.fsl): the decision-kind NAME -> Kind table, and the
// ladder steps each Kind may reach. Pure: no I/O. An unknown name is Irreversible (fail closed:
// a human gate), so a new decision type can never reach Jev or the LLM by being forgotten here.

export type Kind = "Approval" | "Irreversible" | "LowRisk" | "Reversible";

export const KIND_TABLE: Readonly<Record<string, Kind>> = {
  // approval of a tool, dialog, merge or push: rule store / allow list / precondition, else gate
  tool_approval: "Approval",
  dialog_approval: "Approval",
  merge_approval: "Approval",
  push_approval: "Approval",
  // irreversible operations: rule store, else human gate
  irreversible_op: "Irreversible",
  force_push: "Irreversible",
  branch_delete: "Irreversible",
  data_delete: "Irreversible",
  // reversible and low-risk: Jev may classify
  receive_classification: "LowRisk",
  screen_state_label: "LowRisk",
  // any other reversible scene: no Jev
  reversible_scene: "Reversible",
};

export function kindOf(name: string): Kind {
  return Object.hasOwn(KIND_TABLE, name) ? KIND_TABLE[name] : "Irreversible";
}

export type LadderStep = "rule" | "check" | "jev" | "llm" | "gate";

/**
 * The steps after a rule miss, in order (mirrors spec/routing.fsl `rule_miss`): approval ->
 * check then gate; irreversible -> gate; low-risk -> jev (when on) then llm then gate; other
 * reversible -> llm then gate. The rule step itself always comes first and is not listed.
 */
export function ladderSteps(kind: Kind, jevOn: boolean): LadderStep[] {
  switch (kind) {
    case "Approval":
      return ["check", "gate"];
    case "Irreversible":
      return ["gate"];
    case "LowRisk":
      return jevOn ? ["jev", "llm", "gate"] : ["llm", "gate"];
    case "Reversible":
      return ["llm", "gate"];
  }
}
