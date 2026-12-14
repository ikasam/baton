// The pure part of EPIC ownership (spec §3.3 PLAN, CLOSE_EPIC; R11): what an EPIC owner's view of
// one of its EPICs says, and the one verdict that both `decide()` and the `epic close` re-check
// use. No I/O: the facts are read by src/epic/facts.ts.

/** A child PR's state, as the PR port read it. `unknown` (any failure) never allows a close. */
export type PrState = "merged" | "open" | "closed_unmerged" | "unknown";

export interface EpicChild {
  id: string;
  closed: boolean;
  /**
   * The GitHub PR the child's `external_ref` names, if it is one. `state` is read only when every
   * child is closed (no `gh` call needlessly); absent then means unread, which counts as unknown.
   */
  pr?: { url: string; n: number; state?: PrState };
  /**
   * A closed child that recorded nothing to check (bt-rcq.43): no `external_ref` and no `no-pr`
   * label. Its PR, if any, was never read, so the EPIC cannot be closed on it.
   */
  unrecorded?: boolean;
  /**
   * The owner may take this child now (bt-rcq.42): a child its PLAN committed, still open and
   * unassigned, every blocker of which is a closed child of the same EPIC.
   */
  claimable?: boolean;
}

export interface EpicFacts {
  /** Direct children, closed ones included, in id order. */
  children: EpicChild[];
  /** A PLAN was begun (its intent is in L1) and has not finished: the PLAN action stays. */
  planIncomplete?: boolean;
}

/** What the owner does about its EPIC: the PLAN, the CLOSE_EPIC, or a wait (with its source). */
export type EpicVerdict =
  | { kind: "plan" }
  | { kind: "close" }
  | { kind: "wait"; source: string };

const PR_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]{0,9})$/;

/** A child's `external_ref` when it is a GitHub PR URL (strict), else undefined. */
export function parsePrUrl(ref: string | undefined): { url: string; n: number } | undefined {
  if (!ref) return undefined;
  const m = PR_URL.exec(ref);
  return m ? { url: ref, n: Number(m[3]) } : undefined;
}

/** A ref that is not an exact PR URL but looks like a PR (a variant, a `#12`, a github.com link). */
export function looksLikePr(ref: string): boolean {
  return ref.includes("/pull/") || /#\d+/.test(ref) || ref.toLowerCase().includes("github.com");
}

/**
 * What a child's `external_ref` says about a PR: an exact PR URL (`state` is read later), a ref that
 * looks like a PR but is not exact (state `unknown`: never a close, never "no PR"), or no PR (a
 * Jira key, empty).
 */
export function prOfRef(
  ref: string | undefined,
): { url: string; n: number; state?: PrState } | undefined {
  if (!ref || ref.trim() === "") return undefined;
  const exact = parsePrUrl(ref);
  if (exact) return { ...exact };
  return looksLikePr(ref) ? { url: ref, n: 0, state: "unknown" } : undefined;
}

/**
 * The verdict for an owned, started EPIC. `facts` null or undefined = the children could not be
 * read: a wait, never a plan or a close (fail closed). A WAIT source is always one of: `task:<child>`
 * (an open child), `pr:<n>` (its PR is open), `pr_closed:<n>` (closed without merging: the owner must
 * look), `pr_unknown:<n>` (the PR state could not be read: never a close), `no_pr:<child>` (a closed
 * child with neither an `external_ref` nor the `no-pr` label: the owner records the PR URL, or marks
 * the child `no-pr`), `epic_unreadable:<epic>`.
 */
export function epicVerdict(epic: string, facts: EpicFacts | null | undefined): EpicVerdict {
  if (!facts) return { kind: "wait", source: `epic_unreadable:${epic}` };
  if (facts.children.length === 0 || facts.planIncomplete) return { kind: "plan" };
  const children = [...facts.children].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const open = children.find((c) => !c.closed);
  if (open) return { kind: "wait", source: `task:${open.id}` };
  for (const c of children) {
    if (!c.pr) {
      // a ref that is not a PR (a Jira key) or a `no-pr` label was recorded on purpose; nothing at
      // all was not, and a PR nobody named is a PR nobody read (bt-rcq.43)
      if (c.unrecorded) return { kind: "wait", source: `no_pr:${c.id}` };
      continue;
    }
    switch (c.pr.state) {
      case "merged":
        break;
      case "open":
        return { kind: "wait", source: `pr:${c.pr.n}` };
      case "closed_unmerged":
        return { kind: "wait", source: `pr_closed:${c.pr.n}` };
      default:
        return { kind: "wait", source: `pr_unknown:${c.pr.n}` };
    }
  }
  return { kind: "close" };
}

/** The label the input snapshot carries for an owned, started EPIC (R11(1) reads it). */
export function epicActionOf(
  epic: string,
  facts: EpicFacts | null | undefined,
): "plan" | "close" | "take" | "none" | "unknown" {
  if (!facts) return "unknown";
  const v = epicVerdict(epic, facts);
  if (v.kind !== "wait") return v.kind;
  // a startable child the owner can take is a CAN action too (bt-rcq.42)
  return facts.children.some((c) => c.claimable) ? "take" : "none";
}
