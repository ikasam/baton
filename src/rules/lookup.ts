// The precedent lookup that is always logged (design6 "Rule store"). It lives with the rules, not
// in src/log: the log owns the `precedent` event type and `ActionLog.precedent`, and imports
// nothing from here, so the layering runs rules -> log, never the other way.

import type { ActionLog } from "../log/actions.ts";
import { ruleKey, type Scene } from "./key.ts";
import type { Rule, RuleStore } from "./store.ts";

/**
 * Look a scene up in the rule store and ALWAYS append the `precedent` event, hit or miss. A
 * malformed store throws before anything is logged (fail closed); a failed append throws and the
 * caller retries (the lookup is a pure read, so a retry is safe).
 */
export async function lookupLogged(
  store: Pick<RuleStore, "lookup">,
  log: Pick<ActionLog, "precedent">,
  q: { session: string; action: string | null; kindName: string; scene: Scene },
): Promise<{ key: string; key_text: string; hit: boolean; rule?: Rule }> {
  const { key, key_text } = await ruleKey(q.kindName, q.scene);
  const rule = await store.lookup(key);
  await log.precedent({
    session: q.session,
    action: q.action,
    key,
    kind: q.kindName,
    hit: rule !== undefined,
    ...(rule ? { rule: rule.id } : {}),
  });
  return { key, key_text, hit: rule !== undefined, rule };
}
