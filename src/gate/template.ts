// The gate template (spec §3.1): four fixed parts the agent fills (what is decided, why now, the
// effect of each option, a recommendation) plus the fixed answer tokens and the precedent key.
// Pure: no I/O. Everything is validated in code; free text is length-capped and refused when it
// carries a local path or an obvious secret (a gate is shown to the human and kept in beads).

import { canonicalScene, ruleKey, type Scene } from "../rules/key.ts";
import { kindOf } from "../rules/kinds.ts";

export const MAX_DECIDE = 300;
export const MAX_WHY = 600;
export const MAX_EFFECT = 300;
export const MAX_REASON = 300;
export const MAX_KEY_TEXT = 1000;
export const MAX_KIND = 64;
/** A, B, ... H. */
export const LETTER_OPTIONS: readonly string[] = ["A", "B", "C", "D", "E", "F", "G", "H"];
export const APPROVAL_OPTIONS: readonly string[] = ["approve", "reject"];

export interface GateTemplate {
  /** What is decided. */
  decide: string;
  /** Why it is decided now. */
  why: string;
  /** What each option does; same order and length as `options`. */
  effects: string[];
  recommend: { option: string; reason: string };
  /** The answer tokens: a prefix of A..H (2-8), or exactly [approve, reject] for an approval gate. */
  options: string[];
  approval: boolean;
  /** The decision kind name (src/rules/kinds.ts). */
  kind: string;
  /** The precedent key text (canonical JSON, src/rules/key.ts). */
  key_text: string;
}

export type TemplateResult =
  | { ok: true; template: GateTemplate }
  | { ok: false; errors: string[] };

/** Control characters other than tab, LF and CR. */
const CONTROL = {
  test(s: string): boolean {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) return true;
    }
    return false;
  },
};

/** Patterns that must never appear in a gate field. */
const FORBIDDEN: ReadonlyArray<[string, RegExp]> = [
  ["a local path (/Users/)", /\/Users\//],
  ["a local path (/home/)", /\/home\//],
  ["a local path (C:\\Users)", /[A-Za-z]:\\Users\\/i],
  ["a config directory path (~/.)", /~\/\./],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["an API key (sk-...)", /\bsk-[A-Za-z0-9_-]{16,}/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ["an AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["a bearer credential", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i],
  ["a JWT", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/],
  [
    "a credential assignment",
    /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b["']?\s*[:=]\s*["']?[^\s"',;]{6,}/i,
  ],
];

/** A long unbroken token that is not pure hex (hashes and git ids are fine) looks like a secret. */
const LONG_TOKEN = /[A-Za-z0-9+/_-]{40,}/g;

/** Why `text` may not appear in a gate, or undefined. */
export function forbiddenReason(text: string): string | undefined {
  for (const [what, re] of FORBIDDEN) if (re.test(text)) return `contains ${what}`;
  for (const m of text.matchAll(LONG_TOKEN)) {
    if (!/^[0-9a-fA-F]+$/.test(m[0])) return "contains a long token that looks like a secret";
  }
  return undefined;
}

function textField(
  errors: string[],
  name: string,
  v: unknown,
  max: number,
  multiline: boolean,
): string | undefined {
  if (typeof v !== "string") {
    errors.push(`${name} must be a string`);
    return undefined;
  }
  const s = v.trim();
  if (s === "") errors.push(`${name} is empty`);
  else if (s.length > max) errors.push(`${name} is longer than ${max} characters`);
  else if (CONTROL.test(s)) errors.push(`${name} has control characters`);
  else if (!multiline && /[\r\n]/.test(s)) errors.push(`${name} must be one line`);
  else {
    const why = forbiddenReason(s);
    if (why) errors.push(`${name} ${why}`);
  }
  return s;
}

/** Strict schema validation of an already-parsed value. */
export async function validateGateTemplate(raw: unknown): Promise<TemplateResult> {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ["the gate template must be a JSON object"] };
  }
  const o = raw as Record<string, unknown>;
  const allowed = [
    "decide",
    "why",
    "effects",
    "recommend",
    "options",
    "approval",
    "kind",
    "key_text",
  ];
  for (const k of Object.keys(o)) if (!allowed.includes(k)) errors.push(`unknown field ${k}`);

  const decide = textField(errors, "decide", o.decide, MAX_DECIDE, false);
  const why = textField(errors, "why", o.why, MAX_WHY, true);

  // options and approval first: the other fields are checked against them
  let options: string[] = [];
  if (!Array.isArray(o.options) || o.options.some((t) => typeof t !== "string")) {
    errors.push("options must be an array of strings");
  } else {
    options = o.options as string[];
    if (new Set(options).size !== options.length) errors.push("option tokens must be unique");
  }
  let approval = false;
  if (typeof o.approval !== "boolean") errors.push("approval must be a boolean");
  else approval = o.approval;
  if (errors.every((e) => !e.startsWith("options") && !e.startsWith("option tokens"))) {
    if (approval) {
      if (options.length !== 2 || options[0] !== "approve" || options[1] !== "reject") {
        errors.push("an approval gate must have exactly the options [approve, reject]");
      }
    } else {
      const okLetters = options.length >= 2 && options.length <= LETTER_OPTIONS.length &&
        options.every((t, i) => t === LETTER_OPTIONS[i]);
      if (!okLetters) {
        errors.push("a non-approval gate needs the options A, B, ... in order (2 to 8 of them)");
      }
    }
  }

  const effects: string[] = [];
  if (!Array.isArray(o.effects)) errors.push("effects must be an array");
  else {
    if (o.effects.length !== options.length) {
      errors.push("effects must have one entry per option, in the order of options");
    }
    o.effects.forEach((e, i) => {
      const s = textField(errors, `effects[${i}]`, e, MAX_EFFECT, false);
      if (s !== undefined) effects.push(s);
    });
  }

  let recOption = "";
  let recReason: string | undefined;
  const rec = o.recommend;
  if (typeof rec !== "object" || rec === null || Array.isArray(rec)) {
    errors.push("recommend must be an object {option, reason}");
  } else {
    const r = rec as Record<string, unknown>;
    for (const k of Object.keys(r)) {
      if (k !== "option" && k !== "reason") errors.push(`unknown field recommend.${k}`);
    }
    if (typeof r.option !== "string" || !options.includes(r.option)) {
      errors.push("recommend.option must be one of the options");
    } else recOption = r.option;
    recReason = textField(errors, "recommend.reason", r.reason, MAX_REASON, false);
  }

  const kind = textField(errors, "kind", o.kind, MAX_KIND, false);
  if (kind !== undefined && !/^[a-z][a-z0-9_]*$/.test(kind)) {
    errors.push("kind must be a decision kind name (lowercase letters, digits, underscore)");
  }
  const keyText = textField(errors, "key_text", o.key_text, MAX_KEY_TEXT, false);
  if (kind !== undefined && keyText !== undefined && errors.length === 0) {
    const bad = await keyProblem(kind, keyText);
    if (bad) errors.push(bad);
    // an approval kind (tool/dialog/merge/push approval) must be answered approve|reject
    if (kindOf(kind) === "Approval" && !approval) {
      errors.push(`kind ${kind} is an approval kind: the gate must be an approval gate`);
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    template: {
      decide: decide!,
      why: why!,
      effects,
      recommend: { option: recOption, reason: recReason! },
      options,
      approval,
      kind: kind!,
      key_text: keyText!,
    },
  };
}

/** `key_text` must be exactly the canonical text ruleKey(kind, scene) makes. */
async function keyProblem(kind: string, keyText: string): Promise<string | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(keyText);
  } catch {
    return "key_text is not valid JSON";
  }
  const p = parsed as { kind?: unknown; scene?: unknown } | null;
  if (
    !p || typeof p !== "object" || typeof p.kind !== "string" || typeof p.scene !== "object" ||
    p.scene === null || Array.isArray(p.scene)
  ) {
    return 'key_text must be {"kind": ..., "scene": {...}}';
  }
  if (p.kind !== kind) return "key_text kind differs from kind";
  try {
    canonicalScene(p.scene as Scene);
    const k = await ruleKey(kind, p.scene as Scene);
    if (k.key_text !== keyText) return "key_text is not in canonical form";
  } catch (e) {
    return `key_text: ${(e as Error).message}`;
  }
  return undefined;
}

export type GateFixed = Pick<GateTemplate, "options" | "approval" | "kind" | "key_text">;

/**
 * Parse and validate a gate file (JSON). The agent fills only the four parts; when `fixed` is
 * given (the ASK action knows the options, kind and key) those fields are taken from it, and a
 * file that states them differently is refused.
 */
export async function parseGateFile(
  text: string,
  fixed?: GateFixed,
): Promise<TemplateResult> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["the gate file is not valid JSON"] };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { ok: false, errors: ["the gate file must be a JSON object"] };
  }
  const o = { ...(data as Record<string, unknown>) };
  if (fixed) {
    const clash: string[] = [];
    for (const k of ["options", "approval", "kind", "key_text"] as const) {
      if (o[k] !== undefined && JSON.stringify(o[k]) !== JSON.stringify(fixed[k])) {
        clash.push(`${k} differs from the ASK action's`);
      }
      o[k] = fixed[k];
    }
    if (clash.length) return { ok: false, errors: clash };
  }
  return await validateGateTemplate(o);
}

/** The plain text a human reads. Ends with how to answer. */
export function renderGate(t: GateTemplate, id?: string): string {
  const lines: string[] = [];
  lines.push(id ? `GATE ${id}` : "GATE");
  lines.push("");
  lines.push(`Decision: ${t.decide}`);
  lines.push(`Why now: ${t.why}`);
  lines.push("");
  lines.push("Options:");
  t.options.forEach((o, i) => lines.push(`  ${o}: ${t.effects[i]}`));
  lines.push("");
  lines.push(`Recommended: ${t.recommend.option} (${t.recommend.reason})`);
  lines.push("");
  lines.push(`Answer with one of: ${t.options.join(", ")}`);
  return lines.join("\n");
}

/** Canonical bytes of a template, for its hash (field order fixed). */
export function canonicalTemplate(t: GateTemplate): string {
  return JSON.stringify([
    t.decide,
    t.why,
    t.effects,
    t.recommend.option,
    t.recommend.reason,
    t.options,
    t.approval,
    t.kind,
    t.key_text,
  ]);
}

export async function templateSha256(t: GateTemplate): Promise<string> {
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalTemplate(t)) as BufferSource,
  );
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
