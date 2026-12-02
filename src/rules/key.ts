// The precedent key (spec §3.1): decision kind name + the fixed scene fields that identify the
// scene, as canonical JSON, hashed with sha256. Lookup is by exact match on `key`; `key_text`
// is the readable form kept next to a rule. Pure: no I/O.

export type SceneValue = string | number | boolean | null;
export type Scene = Record<string, SceneValue>;

export interface RuleKey {
  /** sha256 hex of `key_text`. */
  key: string;
  /** The canonical JSON the hash was taken over. */
  key_text: string;
}

/** Canonical JSON of a scene: keys sorted, only flat primitive fields, no undefined / NaN. */
export function canonicalScene(scene: Scene): string {
  const out: Record<string, SceneValue> = {};
  for (const name of Object.keys(scene).sort()) {
    const v = scene[name];
    const ok = v === null || typeof v === "string" || typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v));
    if (!ok) {
      throw new Error(`scene field "${name}" must be a string, finite number, boolean or null`);
    }
    out[name] = v;
  }
  return JSON.stringify(out);
}

export async function ruleKey(kindName: string, scene: Scene): Promise<RuleKey> {
  if (kindName === "") throw new Error("a decision kind name is required for a precedent key");
  const key_text = `{"kind":${JSON.stringify(kindName)},"scene":${canonicalScene(scene)}}`;
  const bytes = new TextEncoder().encode(key_text);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const key = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  return { key, key_text };
}
