// Pure validators for the fixed fields of a request (no I/O).

/**
 * Strict RFC 3339 date-time with an explicit zone (`Z` or `+hh:mm`): zone-less and date-only
 * values are refused, since they read as the local time of whichever machine evaluates them.
 */
/** On a task (not on the request): the request it carries out, written by `baton request plan`. */
export const META_REQUEST_REF = "request_ref";

/**
 * A test request says so in its acceptance criteria, which are a fixed field (hashed at RECEIVE, so
 * the marker cannot be added or removed afterwards).
 */
export const TEST_REQUEST_PREFIX = "TEST REQUEST, not from the user:";

export function isTestRequest(criteria: string): boolean {
  return criteria.startsWith(TEST_REQUEST_PREFIX);
}

export function isRfc3339(s: string): boolean {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(\.\d+)?(Z|[+-](\d\d):(\d\d))$/.exec(s);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i]));
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || se > 59) return false;
  if (m[9] !== undefined && (Number(m[9]) > 23 || Number(m[10]) > 59)) return false;
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return d >= 1 && d <= dim && Number.isFinite(Date.parse(s));
}

/** A title can never start with `-` (bd would read a flag) and is never empty. */
export function safeTitle(t: string): string {
  const s = t.replace(/^[\s\-*•]+/, "").trim();
  return s === "" ? "request" : s;
}
