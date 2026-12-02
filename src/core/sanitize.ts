// Text that must never leave baton (shown to a human, kept in beads, or sent to a classifier):
// local paths and obvious secrets. Pure: no I/O. Shared by the gate template and the Jev port.

/** Patterns that must never appear in such a field. */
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

/** Why `text` may not be shown or sent, or undefined. */
export function forbiddenReason(text: string): string | undefined {
  for (const [what, re] of FORBIDDEN) if (re.test(text)) return `contains ${what}`;
  for (const m of text.matchAll(LONG_TOKEN)) {
    if (!/^[0-9a-fA-F]+$/.test(m[0])) return "contains a long token that looks like a secret";
  }
  return undefined;
}
