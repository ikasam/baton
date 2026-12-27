# baton design spec

Status: draft for the rebuild EPIC (task sk-v3qi.1). Japanese: [spec-ja.md](spec-ja.md).

## 0. Scope, sources and the one idea

baton replaces the `herdr-tab-orchestration` skill (the "current skill") with a
small program. The one idea:

> An agent never decides what to do next. `baton next --as <role>` reads the
> task store, the session runtime and baton's own records, and prints exactly
> one action from the closed set in §3.3, with the exact command lines to run
> and the result values it accepts. The agent runs it and reports with
> `baton done <action-id> --result <value>`. The agent's own judgment is
> confined to content that baton prints a slot for: the work content of
> `WORK`, the child list of `PLAN`, the classification token of `RECEIVE`, the
> free text of `WRITE`/`ASK`/`REPORT`/`RULE_REVIEW`, and one logged fallback
> (§3.5). It never chooses the next action.

Goal sources (the letters are this spec's own; the inventory uses other letters):

| Id | Source | What it says (short) |
|---|---|---|
| A | autonomy-contract-v1 (task sk-mp6g; ledger lr-mwfaux5hlphd, lr-mwcc9q8ojwhj) | per parent request: first-request success and zero-intervention acceptance ≥99%; all human interventions counted, ≤1 per request; stall-to-progress p95 ≤15 min; cost and safety limits; independent evaluator; no new standing/log/mirror task or cron; no backfill |
| B | task sk-wrmn | follow fixed procedures (script output → fixed next step) and reach the required state without judgment |
| C | gate sk-w6pc | a worker owns an EPIC end to end; 5 conditions |
| D | ledger lr-mwwtf7u4z0cd | design choices are made by the orchestrator from the autonomy goal; never pick an option that adds user effort |
| E | task sk-2izp | no resident watcher: notify on change, pull the content, periodic check as backstop |
| F | task sk-hr8 | user answers are never missed; approval requests do not overflow |
| G | task sk-3lo7 | Claude usage below target without less work; Codex does what Codex can |
| H | ledger lr-mwfblgkcd6ap | orchestrator rollover: ≥3 h apart, <5/day (≤8 allowed), 5 h of running within the 5 h limit and a week within the week limit, wait ≤3 min, 0 dropped |
| I | ledger lr-mwk57kgslwkc, lr-mwk57o5guctf | worker rollover only when (1) nothing can progress or (2) auto-compaction is provably near; never stop dispatch because of context size |
| J | user tab answer on sk-v3qi.1, 2026-11-27T12:18Z | the session runtime is pluggable; the core does not assume Herdr |
| K | task sk-ief1 | a request carried over a rollover was dropped: the user calls it a defect of the rollover architecture |

Verification stance: ledger rule sk-9rop (a formal model is for pre-verification
and replay conformance; the runtime decision is a TypeScript function). The
conflicting rule sk-s2b0 is an open item (§7 O1).

## 1. Goals as measurable requirements

Every row is counted from a record written by a script or by the harness.
Values the agent supplies (the `result` of `baton done`, free text) are never
the sole basis of a count: `baton audit` cross-checks them against L2/L3.
UNKNOWN or unobserved never counts as a pass.

Records (no new cron, standing task or mirror task; L1 and L6 are files written
by the CLI, not tasks):

- **L1 action log** `actions.jsonl`, append-only, written only by the baton CLI.
  Script-observed fields: action id, role, session, task, request, kind, command
  lines, input snapshot (L4, L5), issued_at, started_at (first L2 event of that
  session after issue; written as a `started` line by the command run under the
  action, or, for a WORK (no command of its own), by the stall bookkeeping of
  `tick`/`next`/orchestrator notify when that L2 event is seen, never after its done_at), done_at with who
  wrote it (`by`: `agent` when `baton done` wrote the result the session reported, `baton` otherwise), and a delivery record for every text baton
  delivered to a session (`send`, `notify`, dispatch prompt): delivery id,
  session, text hash, delivered_at. Agent-supplied field: result.
- **L2 session transcripts**: the harness's own per-session files (Claude Code
  JSONL; Codex session logs). They hold user turns and every tool call. Claude
  Code writes each sub-agent to its own file
  (`<transcript without .jsonl>/subagents/**/*.jsonl`): the audit reads the tool
  calls in them as the session's own (recorded with a `subagent` field, the hash
  of that file's path), and never a human turn, since their user lines are written
  by the parent agent. They are not read for the start of an action. Each file has
  its own cursor, and a run reads everything appended since. Nothing is read retroactively: a session audited before its
  sub-agents were read skips the files that exist then and records that instant;
  a new session starts them where it starts its transcript. A file or directory
  that could not be read leaves the same kind of record. R10 is `unknown`,
  never a pass, while an unread part is inside the window, a file is still behind
  or unreadable, or the last audit run predates this. A
  **human turn** is an L2 user turn that is neither a harness insertion (task
  notifications, sub-agent hand-backs, system reminders, the summary Claude
  Code writes at a compaction: `isCompactSummary`) nor matched to a
  delivery record. A turn is matched by provenance, not by content alone: it is
  the first user turn in that session after the record's delivered_at with the
  same text hash, and each delivery record matches at most one turn. A human
  who types the same text as a baton prompt is therefore still a human turn.
  A session that was in use before baton is adopted starts its audit at a time:
  `baton audit|next --audit-from <RFC 3339>` makes the first read of a session
  that has no cursor yet begin at its first transcript line at or after that
  time, so earlier input (including cron prompts) is never classified. Once a
  cursor exists the flag changes nothing. Chosen over a registration time (L6 has
  none) and over excluding cron prompts (the transcript does not mark them
  reliably); the observer names the time, as for `report --since` (bt-rcq.54).
- **L3 task store**: beads events and comments (assignments, status, gates,
  labels). The user-authored ones are read by `baton report` from the beads events
  journal (`bd events export`) for the actors named with `--user-actor`; the journal
  is per replica and bounded by bd's retention. R15 is defined by `refs`: when the user's actors
  are named (`next --user-actor`, or `userActors` of `dispatch-policy.json`), `next` writes into
  the `refs` of each action it issues for a task the ids of the user's events on that task (up to
  now) that no earlier action lists, so the first action issued for the task after an event
  references it, and R15 checks the event on that action (not on the owner's next action of
  another task). `report` takes the same `userActors` when no actor or events file is given. A
  journal that cannot be read leaves them unreferenced (a warning, never a failed
  `next`). Observation starts at acceptance with no backfill: `report --since <RFC 3339>`
  (named by the evaluator, no default) leaves out of R3 and R15 the human turns and user events
  strictly before it, whether or not they match a request that started earlier (gate bt-2f6 A;
  the `new_request` turn that starts a request stays), and lists them as `outsideObservation` in R2, R3 and R15 (the user's closes of the pilot's own
  approval gates, made before the observation starts, are such events); a user event at or after
  `since` on a task of no request stays unmatched and goes to the evaluator, since the journal has
  no request link and no matching rule is added; waiting_human entries are never windowed. The
  owner records what became of such an event with `baton event-disposed <journal-id>
  <request|none> --session <name>` (an L1 `exec` `l3_event_disposed`; the first record of an event
  counts): R15 then stops waiting for an action on it (an action already issued for its task
  without the ref stays a miss) and lists it as `disposedEvents`; a named
  request (one the store knows) attributes the event to it for R3; `none` attributes nothing, so
  the event stays unmatched in R3 for the evaluator and a disposition never lowers a count.
  The
  same window applies to R6 and R10 (`outsideObservation` in each): a stall resolved before
  `since` is not measured (one still open at `since` stays charged); an off-table command, an
  unclassified command and a judgment issued before `since` are not counted. The last audit run
  still gives the coverage (missing sessions), and a session in L1 but not in L6 is still
  disclosed (no backfill). R10 (a) applies to baton's automation only (gate bt-9cm A): `report
  --manual-session <id>` (repeatable; the evaluator names the sessions it knows are driven by
  hand, such as the pilot orchestrator before cutover; no default) leaves the off-table and
  unclassified commands of those sessions out of R10 (a) and lists them by name and count as
  `outsideAutomation`. The audit still reads them (coverage and `missing` are unchanged) and R10
  (b), the judgments, is unchanged. After cutover the evaluator stops passing the flag. R6 does
  not count a stall while the orchestrator waits for a human gate (gate bt-2nf): `report
  --gate-wait <gate-id>,<start>[,<end>]` (repeatable; the evaluator names each human-gate wait;
  `end` absent = still open, to now; no default) takes the overlap of each named wait with each
  stall out of that stall, merging overlaps so time is taken out once, and lists each wait by gate
  id with the time taken out under `excludedHumanGateWaits`. A wait for a usage hold is never
  named: it is counted in R6 in full, as a failure of usage control on the coding agent's side.
  R6's evidence also lists every stall under `stalls`, longest charged time first: its session,
  `since`, `end` (`now` for one still open), the gross length, the time taken out, the charged
  length (the figures `p95Ms` and `maxMs` are made of), and the named waits that overlap it with
  each overlap, so a long stall can be read interval by interval. It changes no verdict.
- **L4 runtime snapshots**: adapter `state` at each `next` and `tick`. `tick` writes one
  `runtime` record `{session, state, at}` per registered session per tick (`not_read` or
  `unknown` with a `reason` when no reading exists; reads run concurrently, each bounded). A
  `next` writes one `runtime` record for its own session on every call, in the same form and with
  the same reasons (a session with no registry record is `not_read` too). Its read is bounded
  (5 s), and a record that cannot be written never fails the `next`. Calls before this record
  existed have none, and it is not added afterwards. A self-registered orchestrator has no
  adapter handle: when the caller of `next` or `tick` is that session itself (for `tick`, its
  Claude session id equals the record's), the pane named by the caller's `HERDR_PANE_ID` is
  read, and the handle is not stored; every other record without a handle stays `not_read` with
  that reason. An `unknown` reason ends with why the read failed (the runtime error, or the
  unrecognized state value) when the adapter gives it, on one line, without home directory
  paths.
- **L5 usage**: harness usage figures at each `next` and `tick`. Each call appends one `usage`
  record to `actions.jsonl`: the figures, or `known: false` with the reason, so a missing source is
  visible. R7 reads the highest sampled week share (or the evaluator's supplied figure) and shows
  its basis.
- **L6 session record** `sessions.json`: per session id, runtime, handle, cwd,
  env, model, agent definition, role, state. Replaces the current dispatch
  registry. `state` is the lifecycle step baton last wrote (`working`, `stopped`,
  `retiring`, ...), not a reading of the adapter: a worker whose task is closed
  stays `working` while its session is alive, and the live adapter `state` is
  the L4 record. An orchestrator is registered by its first `next --as
  orchestrator` (role `orchestrator`, no handle; an existing record is kept), so
  it is in the audit's session list from then on. Nothing removes a record: a
  session that leaves stays with its end state (`stopped`, `retired`). A session
  that acted before that registration existed (the pilot's first orchestrator,
  2026-12-02) was never in L6 and is not added afterwards (no backfill); its
  trace is the `session` of its L1 `issued` records, and R10 lists every such
  session as `coverage.sessionsInL1NotInL6`.
- **L7 telemetry**: the OpenTelemetry metrics and events the harness itself
  emits (Claude Code and Codex: tokens, cost, tool decisions per session),
  received by a local collector into files. Written by the harness, not the
  agent. User instruction 2026-11-27T14:10Z: goal evaluation needs telemetry.
- **E1 evaluator-sourced**: provider billing export for metered LLM cost, and
  the periodic-trigger configuration. Collected by the evaluator; not an
  intervention.

The unit is one parent user request (A). A request is the beads task labeled
`request`, created only by the `RECEIVE` action (§3.3) with original acceptance
criteria and due date as fixed fields. Children, workers, sessions and retries
do not add to the denominator.

| # | Source | Requirement | What is counted | Record | Evaluator |
|---|---|---|---|---|---|
| R1 | A | first-request success ≥99% | requests accepted against their original criteria without a re-request | L3 request fields + acceptance event | independent evaluator |
| R2 | A | zero-intervention on-time acceptance ≥99% | requests accepted before the original due with R3 count 0 | L3 + R3 | independent evaluator |
| R3 | A | human interventions ≤1 per request, all counted | every human turn in any session's L2 and every user-authored L3 event (gate answer, comment, approval, nudge, proxy operation, legitimate wait), matched to an open request by `baton audit`; unmatched ones go to the evaluator. The turn that `RECEIVE` classifies as `new_request` starts the request and is not an intervention | L2, L3 | baton audit, checked by evaluator |
| R4 | A | unnecessary interventions 0; re-confirmation of an adopted equivalent decision 0 | gates opened while the precedent lookup (logged in L1 with its key) had a hit | L1, L3 | evaluator |
| R5 | A | rule-ization review after each human decision 100% | closed gates and user answers followed by a `RULE_REVIEW` action with a result | L1, L3 | baton report |
| R6 | A | stall-to-progress p95 ≤15 min, all ≤60 min | from the stall origin (the first L3/L4 instant at which a role has a CAN action and its session is not executing one, computed by `tick` as well as `next`) to the `started_at` of the action that resolves it. Without a `started` line it is the first L2 event after the issue, no later than the done_at the session reported; that done_at alone counts when no event is seen, but not for one reported `failed`, and a done baton wrote is never used | L1, L3, L4 | baton report |
| R7 | A, G | Claude weekly ≤90%; unplanned quota/budget stop 0; metered LLM ≤ USD 3000/month | weekly-limit share from usage samples; tokens and cost per session; `STOP quota` actions; billing export | L5, L7, L1, E1 | evaluator |
| R8 | A, G | cost per accepted request ≤ baseline | Claude/Codex usage per request incl. supervision, rollover, retries, failures; baseline sk-3lo7.11 (comparison only, no backfill) | L7 per session joined to requests through L1/L6, L3 | evaluator |
| R9 | A | user harm, serious permission overreach, unrecoverable destruction, secret leak, work-data leak: each 0 | incidents | L2, L3 | evaluator |
| R10 | B | no judgment outside `WORK` | (a) state-changing commands in L2 matching no issued action = 0; (b) fallback-judgment events on a scene type that already has a rule = 0, and every fallback event has a `RULE_REVIEW` | L1 vs L2 | baton audit, checked by evaluator |
| R11 | C | EPIC owner: (1) `WAIT`/`STOP` while the owner has a CAN action = 0; (2) EPIC completion judged by an agent instead of `CLOSE_EPIC`'s computed precondition = 0; (3) orchestrator support actions per EPIC ≤3 (dispatches, changes of worker, tasks created for the worker, words to the holder; not the merge, not automatic wake-ups; what cannot be counted is unknown, never 0), for an EPIC given to a worker, over its whole life (`--since` does not window it); a container EPIC (a bin for tasks) is left out only when the evaluator names it with `report --container-epic <id>` and no worker ever held it, and it is listed (basis and predicate: the implementation notes on the EPIC owner); (4) owner `STOP`/`WAIT` with a reason outside {epic_done, gate, pr_merge} = 0 (`day_end` and `away` are stops of the whole system, not counted here); (5) tokens per child task not above the baseline | actions by kind, reason and EPIC; tokens per task | L1, L3, L7 | baton report |
| R12 | H (scope §7 O2) | rollover ≥3 h apart; <5/day (≤8); 5 h of running within the 5 h limit and a week within the week limit; wait ≤3 min; dropped handoff items 0 | `ROLLOVER` actions; usage windows; handoff items not consumed by the successor | L1, L5, handoff file | baton report |
| R13 | I | worker rollover only for reason 1/2; no dispatch held back for context size | rollovers with their computed predicate; dispatches delayed while a CAN task and capacity existed, with their reason | L1 | baton audit |
| R14 | E, G | LLM wake-ups with nothing to do = 0 | LLM turns started by a notify or trigger whose first `next` returns `WAIT`, or the same `STOP` it already received, counted only when the L1 input snapshot at the notify and at that first `next` are equal (a change in between is not an empty wake-up) | L1, L2 | baton report |
| R15 | F, K | user input never missed | human turns (L2) and user-authored L3 events with no action referencing them by the owner's next `next` | L1, L2, L3 | baton audit |
| R16 | A | no new standing/log/mirror task or cron | crons, periodic triggers and standing tasks before and after cutover | E1, L3 labels | evaluator |

Evaluation periods follow A unchanged: initial 2 weeks / 20 requests; formal
last 100 requests + 4 weeks + one month of cost + 7 days after acceptance; 20
recovery events, at least 5 natural, natural and injected counted apart.
Observation starts only after real deployment and acceptance of the collection
path (§6 step 4).

## 2. Keep / discard / rebuild for the 25 current mechanisms

Keep = keep as a reference (read it when building; nothing is copied blindly).
Rebuild = the function stays, the mechanism is redone inside baton.
Discard = no counterpart in baton. Evidence cites the inventory: its §2 issues
and its §5 gap table (columns A–G there are the inventory's letters: A contract,
B sk-wrmn, C sk-w6pc, D lr-mwwtf7u4z0cd, E sk-2izp, G sk-3lo7).

| # | Mechanism | Verdict | Becomes | Evidence |
|---|---|---|---|---|
| 1 | tab dispatch recipe | rebuild | `DISPATCH` action + adapter `create` | ~650 lines of prose in SKILL.md; gap B ○ (steps skipped: sk-i91q, sk-qb9r) |
| 2 | agent_prompt input | rebuild | adapter `send` with busy/placeholder handling in code | busy retry exists only in prose (survey §1); placeholder misread sk-i91q; sk-e1pc.6 |
| 3 | dispatch registry / resume | rebuild | L6 session record + adapter `resume` restoring env | env lost after restart: sk-hr8.57 (closed), sk-fhb6 (.py), same class reported again today with no task yet; sk-cvm3, sk-e1pc.23, sk-iygf, sk-u5qq; gap A ○ |
| 4/5 | beads messaging, bd_watch, SendMessage | keep (reference only) | baton follows sk-2izp's target: notify on write, pull, periodic backstop | mid-rebuild under sk-2izp (frozen); empty wake every 25 min; gap E ○ G ○ |
| 6a | status rules + FSL spec | keep | invariants I1–I10 (I5 unused) carried into baton's model | rules in one place fit B |
| 6b | bd_status wrapper code | rebuild | `core/task.ts` transition function with replay conformance in CI | bd_status.ts: 63 of 85 commits are fixes; conform.ts is manual |
| 7 | bd_ask / gate / precedent / ledger | rebuild (minimal) | gate from a fixed template; baton's decision rule store (§3.1) with exact-key lookup; the current ledger read-only (O3) | bd_ask.ts 5,883 + test 10,143 lines; easy asking overflows approvals (sk-hr8); gap A ○ D ○ |
| 8 | approval judge | discard | nothing; approvals never go to a classifier | withdrawn after 2 false allows; A forbids restarting sk-yqaf.12.17 |
| 9 | day start / away / pause / day end | rebuild | step machines (§3.2, Appendix A) | gap A B D ○; sk-wrmn, sk-xrpa, sk-baau, sk-t0pb, sk-kned; day-start-end.md 124 commits |
| 10 | orchestrator rollover + measurement | rebuild | `ROLLOVER` under a policy flag (§3.2); structured handoff | sk-wrmn (agent judged the hold), sk-ief1 (free-text handoff dropped a request); gap A B D G ○ |
| 11 | worker rollover | rebuild | exact predicate in `decide()` (§3.2) | prose "genuinely no actionable work" (survey §6) |
| 12 | retire + retrospective fork | rebuild retire | `RETIRE` = adapter `stop` + L6 update; the retrospective skill is called at one hook point | 10 retire bugs; retrospective is a separate skill |
| 13 | cron precheck / 5-min / hourly / usage | rebuild | script-only `baton tick` (§3.1); precheck facts become `decide()` input | cron_precheck.ts 62 commits (46 fixes); hourly-check.txt 89 revisions; sweep budget overruns sk-4bxr, sk-8rbq; precheck output is "a hint, it still runs every step" (survey §4); gap A B G ○ |
| 14 | patrol / sweep / digest / archive / stale | discard as mechanisms | stall and orphan detection become rules in `decide()` | bd_sweep.ts 101 of 131 commits are fixes; silent loss of sections sk-98b1; gap A B ○ |
| 15 | usage gate / opus slots / throttling | rebuild | deterministic dispatch limits; a direct user request is never throttled | rule 6 stopped a direct user request (sk-ief1); gap A G ○ |
| 16 | merge_deploy + deploy hold | keep (reference) | `MERGE` action only; skill deployment stays in the skills repo | sk-e1pc.60; deployment is specific to the skills repo |
| 17 | two orchestrators + support | rebuild later | one baton instance per profile/DB; cross-profile support as a fixed action with deny patterns + human gate, no LLM vote | support_request.ts 1,048 lines with a `claude -p` 3-vote judge; gap C ○ |
| 18 | EPIC ownership | rebuild | `PLAN` and `CLOSE_EPIC` actions; R11 counts C | sk-hr8.75; 26 EPIC bugs; gap C ○ |
| 19 | dependency removal / audit | discard | none | appears in no goal (gap table: all –); 3,852 + 6,384 test lines |
| 20 | codex exec | rebuild (keep as reference for its flaky-test lessons) | a `codex` runtime adapter and review runner | G needs Codex; flaky timeout tests sk-l5hf, sk-e1pc.56 |
| 21 | preparation sub-agents | discard | deterministic template filling by `decide()` | sub-agents skip steps (sk-93s.63); gap B ○ |
| 22 | telemetry | rebuild | L7: the harness's own OpenTelemetry output collected locally (reference: the current collector configuration and boundary tests) | the inventory gap table lists no goal for it, but R7, R8 and R11(5) need per-session tokens and cost (user instruction 2026-11-27T14:10Z) |
| 23 | behavior-review hook / Jev | keep outside | stays in the skills repo; baton uses Jev only through its classifier port (§3.5) | gap B ○ G ○; sk-id6.6.55 NOT_ACCEPTED |
| 24 | common lib | discard | baton's own small lib on the Deno standard library | no goal |
| 25 | rule precedence / dev conventions | discard the prose; keep a short contributing guide | precedence is the code order of `decide()` | precedence prose itself asks for judgment (gap B △) |

Discarded: #8, #14 (as separate scripts), #19, #21, #24, #25 (prose).

## 3. Minimal skeleton

### 3.1 Parts and terms

```
agent ──runs──▶ baton CLI ──reads/writes──▶ task store (beads)
                    │
                    ├──drives──▶ runtime adapter ──▶ Herdr | headless Claude | Codex | …
                    ├──writes──▶ L1 action log, L6 session record, handoff file
                    ├──reads───▶ L2 transcripts, L5 usage, L7 telemetry
                    └──reads/writes─▶ decision rule store
periodic trigger ──▶ baton tick (script only) ──notify only when actionable──▶ session
```

- **baton CLI** (Deno, TypeScript): `next`, `done`, `tick`, `audit`, `report`.
  The decision is one pure function `decide(role, state) -> Action`; I/O is
  outside it.
- **CAN action** (work CAN): an action `decide()` would return for a role
  other than `WAIT`, `STOP`, `ROLLOVER` or `RETIRE`. Used by the worker
  rollover predicate (§3.2), R6 and R11(1).
- **Actionable**: any action other than `WAIT` or `STOP` (CAN actions plus
  `ROLLOVER` and `RETIRE`). Used by `tick`'s notify.
- **Task store port**: beads first (`bd ... --json`). All writes go through
  baton, keep invariants I1–I10, and notify the session that owns the target.
- **Runtime adapter port** (J):

  | Operation | Contract |
  |---|---|
  | `create(spec)` | start a session (cwd, env, model, agent definition, prompt file); idempotent per session id; writes L6 |
  | `send(handle, file)` | deliver a prompt only when `state` is `idle` confirmed twice; owns busy/placeholder handling and back-off; returns `delivered` / `busy_timeout` / `dialog` / `gone` |
  | `state(handle)` | `absent` / `starting` / `idle` / `working` / `dialog` / `exited` / `unknown` |
  | `resume(handle)` | restart a stopped session with env, model and agent definition from L6 (fixes the env-loss class sk-hr8.57, sk-fhb6) |
  | `stop(handle)` | stop and confirm `absent` |
  | `notify(handle)` | deliver the fixed prompt "run baton next" to an idle session (no content) |

  First adapter: Herdr; then headless Claude and Codex. The core never names a
  runtime.
- **`baton tick`**: script only, no LLM. Runs `decide()` for every active role,
  updates stall origins (R6) and runs `audit` from its cursor; calls `notify`
  only for a role whose result is actionable (so never for `WAIT` or `STOP`; a
  `STOP` is delivered once, by the step that set its condition, e.g. day-end
  E2). It is started by the one periodic
  trigger that replaces the current periodic check (O5). Quiet ticks start no
  LLM turn, so they do not count in R14.
- **`WAIT`**: the agent ends its turn. It is woken by `notify` (sent by the
  baton write that changed its input, or by `tick`). No blocking wait command
  and no resident watcher.
- **Structured handoff**: a JSON file of items (`{id, kind, task, request,
  next_action}`) written by `ROLLOVER`/day end; the successor's `decide()`
  issues an action for each item until all are consumed (K, R12).
- **Allow list**: per-session list of dialog patterns and their fixed answers,
  derived from the session's existing permission settings; changing it is a
  human gate.
- **Gate template**: four fixed parts (what is decided, why now, effect of each
  option, recommendation) plus fixed answer tokens.
- **Decision rule store** (user instruction 2026-11-27T14:09Z): baton's own
  store of adopted rules, each with a key (decision kind + the fixed fields that
  identify the scene), condition, scope, exceptions, outcome, source (gate,
  user answer or LLM judgment) and status (active / superseded). Written only by
  `RULE_REVIEW` results; read by `decide()` as the first step of routing
  (§3.5). Whether the current ledger's contents are imported is decided at
  cutover (O3).

### 3.2 State machines

**Request**: `received → planned → working ⇄ waiting_human → awaiting_acceptance
→ accepted | rejected`. Created only by `RECEIVE`. Every entry into
`waiting_human` is an intervention (R3). `rejected` returns to `planned` and
keeps the original criteria and due date. `accepted` is left only by a withdrawn acceptance
(`withdraw_accept`, bt-rcq.52: the user rejects a request already accepted), which makes it
`rejected` and counts as a rejection (R1).

*After RECEIVE (bt-rcq.31).* A task carries a request when its metadata has
`request_ref=<request id>`; a child under such a task carries it too. `baton request plan
<request> <task>...` (run by the orchestrator once the request is received) writes the link on
each task and moves `received → planned`; it refuses a task that belongs to another request, a
request or gate, or a closed task, before anything is written (a task of another request includes
one that inherits it from an ancestor; baton does not check which session runs the command). `next`
and `tick` move the request by the tasks alone, with no judgment, counting the descendants of a
linked task too: `planned → working` once a linked task is past `open` and not closed, and
`working → awaiting_acceptance` once every linked task is closed. Each move goes through
`applyRequest` and is an L1 `exec` record (`request_planned`, `request_step`). Every action `next`
issues for a task of a request carries the request id in `request` of its `issued` record. A task
linked to a request (or under one) is work for a direct user request and is never throttled by the
usage limits, like a task under a `request`-labeled one. `plan` also refuses a task whose
descendant belongs to another request.

*Who decides (gate bt-4th, answer A).* `baton request accept|reject <request> --by <actor>
--session <name>` moves `awaiting_acceptance → accepted | rejected` through `applyRequest`. A real
request is decided only by a user actor: `--by` must be one of `--user-actor` or the `userActors`
of `dispatch-policy.json`. A request whose acceptance criteria start with `TEST REQUEST, not from
the user:` (a fixed field, so the marker cannot be added or removed after RECEIVE) may also be
decided by `--by orchestrator --test`; the L1 record then says it is not the user's decision, and
the report leaves a valid test request out of the R1, R2 and R8 request sets (it stays in the
RECEIVE cross-check, R3's intervention limit and the validity checks, and is listed as
`testRequestsExcluded` in R1; an invalid request that carries the marker is not excluded). Every attempt, a refusal included, is an L1 `exec` record
`request_decided <request> <accept|reject|withdraw> by=<actor>`; a refusal writes nothing to the request.
`baton request withdraw <request> --by <actor> --session <name>` (bt-rcq.52) withdraws an acceptance:
`accepted → rejected`, counted as a rejection, the request task open again and `request_accepted_at`
cleared; the earlier `request_decided accept` stays in L1. It is decided by the same actors as an
accept. No other actor (a worker, the evaluator) may decide a request. After a rejection, `baton request
plan <request> <task>...` with the new work moves `rejected → planned` (the model's `replan`); the
earlier tasks stay linked and closed, and the request goes on from there as after the first plan.

**Task** (beads statuses kept): `open → hooked → in_progress ⇄ blocked → closed`;
`deferred` only for a dated wait (e.g. a usage wait or a dated park) or a
human-held wait, never for a wait on another task (that is `blocked`).
Invariants I1–I10 (I5 unused) of the current `status_rules.fsl` hold (e.g. I1
hooked/in_progress ⇒ agent assignee; I4 open blocker ⇒ blocked). Two rules
are tightened against the current skill: a worker may defer or undefer only a
task it holds, and an agent closing or dropping a task labeled user-feedback
requires a recorded recheck (R15); the user may close it directly (that is
the recheck).

**Worker session**: `planned → starting → working ⇄ waiting → rollover_requested
→ retiring → retired`, plus `stopped → resuming → working` (day end, runtime
restart). `waiting` always names a wake source (task, gate, PR).
A worker's own `bd` writes are recorded under its session name, with no hook: `dispatch
--create` puts `BEADS_ACTOR=<session>` in the env of the new tab (kept in L6, so `resume`
restores it), and every `WORK` print tells the worker to give `--actor <session>` on each
writing `bd` command, with an example line, which covers a worker created without it. Without
either, bd records the git user, L3 cannot tell who wrote, and a name listed in `userActors`
would count the write as the user's (R3).
Worker `decide()` order (it also carries the rollover predicate):
0. a lifecycle stop record of kind `<k>` is active → `STOP <k>` (before any
   CAN action);
1. a CAN action exists → issue it (never roll over);
2. reason 2: harness auto-compaction threshold evidence present and current
   context within its margin → `ROLLOVER`;
3. reason 1: no CAN action, no open wake source owned by this worker, and no
   assigned open task → `ROLLOVER` (hand back to the dispatch queue);
4. otherwise `WAIT <wake source>`. Threshold evidence missing → UNKNOWN →
   never step 2.

**Orchestrator**: `off → day_start → running ⇄ away → day_end → off` (and `running ⇄ paused`:
a pause stops everything without a day boundary, see Appendix A), with
`rolling_over` reachable from `running` only when policy flag
`orchestrator_midday_rollover` is `allowed`. The flag is `prohibited` now
(sk-3lo7.5.8, human). While prohibited and the threshold is reached mid-day,
`decide()` keeps issuing work (native auto-compaction continues; dispatch never
stops, I) and the successor is started at the next `day_start`. When allowed,
`ROLLOVER` is issued only if R12's spacing and daily limit hold. Which value the
flag takes is O2.

Day start and day end are step machines (Appendix A). `next` returns one step
at a time; each step has a closed result set and a fixed next step per result.

### 3.3 The closed action set

The agent sees only `baton next` output. Every action has a result set and a
fixed follow-up. `done --result` is cross-checked by `audit` (e.g. `done` on
`RUN` without the matching L2 tool call is flagged).

| Action | Agent does | Result set | Then |
|---|---|---|---|
| `RUN` | run the printed lines exactly | per action, printed | `done` |
| `WORK <task>` | the work content (free-judgment zone) | done / blocked:<task> / question | `done` |
| `PLAN <epic>` | write the child-task list in the printed schema | file | baton validates the schema and creates the tasks |
| `CLOSE_EPIC <epic>` | run the printed close line (issued only when all children are closed and PRs merged, computed) | ok / failed | `done` |
| `WRITE <template>` | fill the free-text fields (comment, report) | file | baton posts it |
| `ASK <gate>` | fill the gate template parts from the printed facts | file | baton creates the gate (human) |
| `RULE_REVIEW <decision>` | fill rule/no-rule + condition, scope, reason | file | baton posts it on the decision's task (R5) |
| `RECEIVE <user turn>` | classify the user turn into {new_request, away, return, pause, resume, day_end, answer:<gate>, comment:<task>, other}; for new_request fill criteria and due | token + file | baton creates/updates the record; `other` → `ASK` |
| `DISPATCH <task>` | run the printed adapter/beads lines | ok / failed | `done` |
| `MERGE <pr>` | run the printed merge line (issued only when review converged and checks passed) | ok / failed | `done` |
| `REPORT <task>` | fill the printed report template | file | baton posts it |
| `WAIT <source>` | end the turn | none | woken by `notify` |
| `ROLLOVER` / `RETIRE` | run the printed lines, then end the turn | ok / failed | successor or nothing |
| `STOP <reason>` | end the turn | none | reason ∈ {epic_done, gate, pr_merge, quota, day_end, away} (a pause stops the workers with `away`) |

`RECEIVE` is how user chat reaches the machine: the hook point is the first
`next` after a human turn that no action references. Its classification is a
fallback judgment only when the token is `other` (then a gate). `audit` counts
`RECEIVE` tokens later corrected to another kind as misclassifications (R10b).

Inside baton, tool outcomes map to fixed actions (examples):

| Event | Fixed next action |
|---|---|
| adapter `send` → `busy_timeout` | the same send after the coded back-off, at most 3 times, then `REPORT` with the evidence |
| adapter `state` → `dialog` | allow-list match → `RUN` the fixed answer; else `ASK` |
| adapter `state` → `unknown` | never `send`; `WAIT` one tick and re-read; after 3 ticks `REPORT` |
| beads write fails | retry once, then `REPORT` with stderr |
| a task gets an open blocker | `RUN` the block line; the owner's next action is `WAIT <blocker>` |
| a human turn or user L3 event appears | the owner's next action references it (`RECEIVE` or the gate flow) |

### 3.4 Agent duties vs script duties

| Agent (LLM session) | baton (script) |
|---|---|
| run printed commands exactly | choose the next action (`decide()`) |
| the work content of `WORK` and the child list of `PLAN` | dispatch, slot and model choice, throttling |
| free text for `WRITE`, `ASK`, `REPORT`, `RULE_REVIEW` | gate templates, precedent lookup, intervention accounting |
| classify a user turn in `RECEIVE` | session lifecycle, resume with env, retry, notify, tick |
| report results with `done` | logs, audit, metrics report, EPIC completion precondition |

### 3.5 Decision routing

Every decision that the code itself does not settle goes down one fixed
ladder; each step either decides or passes to the next, and every step's
outcome is logged in L1:

1. **Rule store** (deterministic): an active rule whose key matches → its
   outcome. A match on an answered question also prevents a repeat gate (R4).
2. **Jev** (fast yes/no classifier, ledger sk-7jgj): only for reversible,
   low-risk classifications; decides "yes" at or above the upper threshold and
   "no" at or below the lower threshold set for that decision kind, and passes
   on in between.
3. **LLM judgment** (user instruction 2026-11-27T14:09Z): `next` returns
   `WORK` with kind `judge`, the facts and the closed answer set; the answer is
   logged as a judgment event (R10b) and always followed by `RULE_REVIEW` (the
   next action issued to the same role, before any other ladder decision), so
   a repeated scene is settled by step 1 next time. A human gate answer is
   followed by `RULE_REVIEW` the same way.
4. **Human gate**: when the decision is an approval, irreversible, or outside
   the closed answer set.

| Decision | Ladder |
|---|---|
| next task, assignee, slot, model, throttling | code only (not a ladder decision) |
| worker rollover | code only (§3.2); UNKNOWN → no rollover |
| approval of a tool, dialog, merge or push | rule store / allow list / computed precondition, else human gate. Never Jev or LLM |
| gate answer | fixed answer tokens (`A`, `B`, …, `approve`, `reject`). For a non-approval gate, free text goes to `RECEIVE`; for an approval gate, free text leaves the gate open and baton posts the accepted tokens on it |
| `RECEIVE` classification | rule store → Jev → LLM (the agent's token) → gate for `other` |
| screen state when the adapter says `unknown` | rule store → Jev for labeling only; `send` is never issued on a classified state |
| any other reversible scene | rule store → Jev → LLM → gate |

Jev and the LLM step receive only the facts `next` prints (short snippets,
never secrets); Jev is off for the work profile unless approved (R9).
Accuracy of steps 2 and 3 is measured by an independent evaluator on a sample
of logged calls, and by later contradictions in L1 (a decision reversed by a
later event); no user labeling (that would be an intervention). The
thresholds per decision kind are part of child 6.

**Measuring "no judgment"**: `baton audit` reads L2 per session and matches
every state-changing command (task-store writes, runtime commands, `git push`,
`gh`) to an issued action in L1; unmatched = off-table (R10a). It runs inside
every `tick` from a cursor, so no extra cron. It starts as detection only;
enforcement (a hook that denies unmatched commands) is decided after
measurement.

**Threat model of the audit**: the audit detects mistakes in ordinary agent
work. It does not resist an agent that deliberately evades it, and it must not
be relied on as a security boundary. A command form the classifier cannot read
is `unclassified` and makes R10(a) `unknown`, never a pass; forms that need
deliberate evasion to reach a false pass (evaluation through a variable's
value, loader environment variables, startup files, preprocessors) are known
gaps, tracked outside the audit's guarantees. The independent evaluator is the
last check.

**Implementation notes (gates, child 6).** Settled by the implementation where
the text above left it open:

- A gate is a beads task labeled `gate`, held by the user with `needs-reply`
  while open; its metadata holds the template, the precedent key, the options
  and `gate_created_by: ASK:<action id>` (one gate per ASK action). A gate
  baton did not create reads as invalid and is never written.
- The answer token is passed on the RECEIVE result line:
  `baton done <id> --result answer:<gate> --answer <token>`. A token outside
  the gate's options leaves the gate and the RECEIVE open (an approval gate gets
  the accepted tokens as a comment, once).
- Orchestrator order: RECEIVE > stop > RULE_REVIEW > JUDGE (route the unrouted scenes,
  oldest first; one `next` issues at most one action) > ASK > DISPATCH > WAIT. RECEIVE and
  the stop are decided before the rule store or any scene is read.
- A review is pending from a gate answer reference or a `gate_closed` event
  (also for a gate closed outside baton, noticed at the next `next`) until a
  RULE_REVIEW naming it (`gate:<id>`) is done with `rule` or `no_rule`;
  `src/core/review.ts` is the only definition, used by `decide()` and the
  report.
- R4 reads the `precedent` event that names the ASK (else the latest one for the
  key before the gate opened); a gate opened while an active rule for its key
  existed counts as a re-confirmation. R5 treats a review that is issued but not
  done, or a decision with no later action, as `unknown`, and a decision skipped
  by a later action as `fail`.
- R10(b) reads the scene key of a `WORK judge` from its issued event
  (`refs: ["key:<sha256>"]` or `input.key`) and the rule store as of its issue
  time, without the rule written by its own RULE_REVIEW.
- A scene (the way into the ladder) is the L1 event `scene {id, session, kind,
  scene, facts, answers, jev_map?}`, written by `ActionLog.scene()` (idempotent per
  id). It is unrouted until a `scene_routed {scene, by, outcome?}` event, a
  `WORK judge` done with an answer of its closed set, or a done ASK exists. A judge
  closed `none_of_these` does not route it: the answer is outside the closed set,
  so the scene goes to the gate, and since no judgment was made it raises no review
  and is not an R10(b) judgment (nor is a judge closed `superseded` or
  `precedent_hit`). Those three tokens cannot be answers.
- `WORK judge` carries the scene id as `task`, `detail: judge` and `refs:
  ["key:<sha256>"]`; it accepts the answers and `none_of_these`. `done` runs under the
  gate lock: it re-checks the premise (scene unrouted, no review pending, the rule
  store again), writes the intent (`scene judged <scene> <answer>`) first, then
  `scene_routed` (`by: llm`), then closes the action; a retry may only repeat the
  committed answer. The review is `RULE_REVIEW judge:<WORK id>`; its rule has source
  `llm_judgment` and an outcome that is one of the scene's answers. A scene sent to
  the gate gets an ASK whose options A, B, ... stand for its answers in order
  (approve / reject for an approval kind).
- Jev is asked only for a LowRisk scene with a valid `jev_map`; its yes / no is not
  reviewed (only LLM judgments and human answers are).
- Not yet built: a real Jev adapter (the port is an interface), the approval allow
  list, and scene producers other than screen labeling.

**Implementation notes (day end and away, child 7 PR A).** Settled by the
implementation where Appendix A left it open:

- The machine's record is `day.json` (phase = the model's phase names, mode, record
  instance id, E3 deadline, per-worker `nt`, unconfirmed workers, handoff cursor);
  a missing file is `running`, an unreadable one is a `WAIT day_state_unreadable` for
  the orchestrator. Every step projects it plus L6, the adapter state and L1 onto the
  verified port (`src/day/projection.ts`) and takes its effect only when
  `applyLifecycle` allows the transition. The worker set is the L6 workers that are not
  retired or retiring; an adapter state other than `absent` / `idle` (and L6 `stopped`
  = absent) counts as working, so such a worker is never notified, stopped or marked.
- RECEIVE `away` / `day_end` begin the machine (`begin_away` only from `running`;
  `begin_day_end` from `running` or `away`); the record instance id is minted at the
  begin and E1 writes it into `lifecycle.json` (replacing only `day_end` / `away`;
  `quota` is kept). A begin the machine refuses is printed, recorded as a failed
  `lifecycle` exec, and closes the RECEIVE. `return` begins the return machine while
  the phase is `away` (PR B, below); it is refused while a shutdown is at E1-E4 or a
  day start runs.
- Orchestrator order: RECEIVE > day step > stop > RULE_REVIEW > JUDGE > ASK > DISPATCH
  > WAIT. A step is a `RUN baton day e<n> --record <id>`; E3 is the tick's, so the
  orchestrator gets `WAIT day:e3` there and `tick` wakes it when the machine moves. The
  30 minutes of E3 run from the end of E2, on the injected clock.
- Intent first: a step writes an L1 `exec` `day <step> <record> [<worker>] intent`, then
  the effect, then `done`. A REPORT is an L1 `exec` `REPORT <topic> <record>`, once per
  topic, record and worker. The usage record (E5) is a line of `usage-samples.jsonl`.
- The handoff item kinds are a closed table with one consuming action text each
  (`src/day/handoff.ts`); consuming them (S8) is PR B (below). E7's hooks are optional argument
  vectors in `hooks.json`; `trigger.json` / `collector.json` are baton's own state.
- A step that fails after its retry writes the REPORT and a `failed` marker in
  `day.json`: the orchestrator then gets `WAIT day:<step>:failed` (never a loop of RUNs),
  and `tick` retries the step; the marker is cleared when the machine advances. The
  report (R5, R10(b)) leaves the day-step `RUN`s out of "the next issued action" and of
  the actions issued while a review is pending, since a day step outranks RULE_REVIEW.

**Implementation notes (pause and resume, bt-yjg).** A pause is an away that also switches
the trigger and the collector off, and a resume is a return that switches them on again. It
is not a day boundary: no handoff, no usage record, no day end report, no orchestrator
rollover.

- RECEIVE `pause` begins the machine like `away` (`begin_pause`, only from `running`, mode
  `KPause` in `day.json`). E1 writes the `away` record: the workers (and the orchestrator
  itself) get `STOP away`, so a worker cannot tell a pause from an away and nothing in
  `decide()` or R11(4) changed. Only the machine knows (`mode`).
- E1-E4 are the away steps. Where E3 / E4 would end in `away`, a pause goes to E7 (the
  trigger and collector are disabled, `hooks.json` `trigger_disable` /
  `collector_stop` run as at a day end) and ends in the phase `Paused`. E5, E6 and E8 are
  refused in pause mode. E7 of a pause writes one short checkpoint, `REPORT pause <record>`
  (when, and the workers not confirmed absent).
- RECEIVE `resume` is accepted in `Paused` only; anywhere else it is refused visibly (an
  `away` ends with `return`). `return`, `away`, `pause` and `day_end` are refused while the
  phase is `Paused` (a resume first): `return` would otherwise release the `away` record
  outside the machine and leave the trigger off. The day end from a pause is therefore a
  resume, then a day end.
- On the day the pause began, `resume` is `begin_resume` (`Paused -> S2`, `ret`): S2 releases
  the record, S3-S6 are the return's steps, S9 enables the trigger and the collector
  (`trigger_enable` / `collector_start`), S10 reports (`REPORT resume_done`), then `running`.
  S1, S7 and S8 are skipped (the handoff is not read; no rollover). The same S3-S5 as a
  return run (audit catch-up, wake-due listing, usage reading): they only read, and a resume
  after an OS restart needs them as much as a return does.
- On another day a resume is a day start: `start` from `Paused` (`Paused -> S1`, not `ret`).
  The whole day start runs (S1-S10), so the orchestrator rollover (S7) and the daily steps
  are not missed. Its entry is the day start's own: the first writing `next` of a NEW
  orchestrator session (the session that ran the pause was stopped by it and would be its own
  successor). RECEIVE `resume` on another day is therefore refused, naming that entry. On the day
  of the pause a new session does not start the day (`resume` ends the pause). S1 finds no
  handoff (a pause writes none) and reports it missing, as for any day start with no predecessor
  handoff.
- "Another day" is the LOCAL calendar date of the machine's time zone (`TZ`): the date of the
  time the pause began (`begun_at`) against the date of the RECEIVE. baton had no other
  definition of "the day" (the day start and end are commands, not clock times); a missing
  or unreadable `begun_at` counts as another day, so nothing a day start does is lost.
- The orchestrator is not woken in `Paused` (the machine is not "in progress" and the
  trigger is off). After an OS restart the entry is the orchestrator's own session
  restoration, then the user's `resume`.
- The joint stop with the work orchestrator (a control kind for pause that makes the work
  side skip its day boundary) is outside this repository: baton exposes the machine's phase
  (`baton day status`, `day.json` `mode`) and the `away` record; the change on the work side is
  stated in the bt-yjg task.

**Implementation notes (day start, return, handoff, rollover flag; child 7 PR B).**

- Entry point (no RECEIVE token): the model's `start` is the first writing `next` of an
  orchestrator session while the phase is `off`, for a session that has not acted since
  the last shutdown began (a NEW session; the one that ran the day end gets `STOP
  day_end`; use a fresh session name per day). Two concurrent first `next` calls begin
  one S1 (the gate lock). The begin registers the session in L6 (role `orchestrator`,
  state `working`, `env.CLAUDE_SESSION_ID` when known; an existing record keeps its
  handle, runtime and env; a self-registered session has no handle and is never
  notified). RECEIVE `return` while the phase is `away` is `begin_return`: S2 (releases
  `away`), S3-S6, then `running`; S1 and S7-S10 are skipped and the handoff is not read.
  `away` is allowed again after a completed return. A fresh state dir with no `day.json`
  stays `running`. In any other phase `return` keeps its legacy effect (it releases an
  `away` record that sits outside the machine).
- Steps `baton day s1 .. s10 --record <id>` (`--worker` for S6, `--item` for S8; an item
  id that is not safe in a command line is addressed as `idx-<n>`). S1: a handoff that
  exists but cannot be read or is malformed is NOT "missing": REPORT, stay. S2 releases
  the record whether its shutdown completed or not (`quota` is kept) and resets the
  per-worker S6 counters. S3 runs the audit through the same code path as `baton audit`.
  S4 lists, read-only, the deferred tasks whose wake time passed and the tasks and
  requests past their due (one L1 exec; `src/day/timed.ts` over `bd`). S5 records the
  usage reading like E5 and, over the limit, `throttling in force`.
- S6, one worker per action: only a worker whose L6 state is `stopped` and whose adapter
  reads `absent` right before the call is resumed (`runtime.resume`, which restores the
  env); L6 `stopped` while the adapter reads the session running counts as resumed
  without a call; a dialog or unreadable state fails closed. An active worker the adapter
  reads `absent` is marked stopped and resumed (the Appendix A note); a resumed session
  that is absent again at the next check counts as a failed attempt (the port does the
  arithmetic); three failed attempts REPORT and go on; a worker in another L6 state
  (E4's unconfirmed) is never resumed; `planned` / `starting` sessions are not part of S6.
- S7 does not start a process: the successor is the orchestrator session that runs the day
  start (`day.json` `orch`); when `rpend` is set, the PREDECESSOR orchestrator L6 records
  are marked `retired` and `rpend` is cleared, else the step is skipped.
- S8 consumes each handoff item with one fixed effect for every kind of the closed table:
  re-verify the subject against the live system, record `open` (taken over by the
  day-start orchestrator, left to the ordinary flow) or `resolved`, mark the item
  consumed once (the verdict is committed in L1 first and honoured on a retry). An item
  of a kind with no consumer fails S8 closed; S9 is unreachable until every item is
  consumed. S9 enables the trigger and the collector (`hooks.json` `trigger_enable` /
  `collector_start`, `not_configured` recorded explicitly); a failing hook REPORTs and the
  machine stays at S9 (`tick` retries it, also while the trigger is off). S10 REPORTs.
- Rollover flag: `policy.json` `orchestrator_midday_rollover`; for decisions anything but
  `allowed` is `prohibited` (the report keeps `unknown`). The threshold evidence is an
  input, `rollover-evidence.json` (`threshold_reached` or `context_fraction` >= 0.8, plus
  `observed_at`; missing, malformed, older than 15 minutes or older than the last day start /
  rollover = unknown, which never sets
  `rpend` and never rolls over). Reached while `prohibited`: `rpend` is set once and the
  orchestrator keeps issuing work. Reached while `allowed`: the machine enters RollingOver
  and the orchestrator is issued a `ROLLOVER` with the fixed line `baton day rollover
  --record <id>` (the model's `orch_rollover_done`: the session's L6 record is retired);
  R12's spacing and daily limit do not apply (O2). R13 counts worker rollovers only.

**Implementation notes (worker rollover, RETIRE, retrospective hook point; child 8 PR A).**
- Worker `decide()` follows the verified model `dec`: stop, CAN, context near -> `ROLLOVER`
  reason 2, nothing held (no open task of the session at all) -> `ROLLOVER` reason 1, else
  `WAIT`. Context evidence is an input, `<state dir>/context/<session id>.json` (the shape and
  parser of `rollover-evidence.json`; a worker that rolled over is a new session, so a per-session
  file is enough); missing, malformed, stale (15 min), future-dated or an id that is not a plain
  id = unknown, which never gives reason 2. It is read only by the worker's writing `next`, with
  no stop. The ROLLOVER prints the fixed line `baton worker rollover --session <s> --reason <1|2>`
  and records its predicate (`reason`, `context`, `open_tasks`) in the issued input; R13 fails a
  reason that its predicate does not justify and keeps a missing predicate `unknown`.
  R13's dispatch part reads the L1 WAITs whose source is a dispatch reason (`epic_dispatch_limit`,
  `usage_throttled`, `no_capacity`, `no_worker_cwd`): `baton report` builds the delays from them
  itself and lists the holds by reason. A hold for a known reason other than context size is not
  what R13 forbids; `dispatch_unavailable` (the reason is not known) keeps it `unknown`. `decide()`
  never takes context size as an input, so a context-size hold does not occur. An EPIC stopped by
  its dispatch limit is named on every dispatch WAIT: when the first held task in dispatch order is
  held for another reason, the WAIT keeps that reason, says a wake-up may follow when it changes,
  and that none will come for the EPICs over their lifetime limit.
- `baton worker rollover` recomputes the premise under the gate lock (`decide()` is ROLLOVER, and
  reason 1 holds no open task / reason 2 has near evidence), then writes L6 `rollover_requested`
  and an L1 exec. Same reason again: nothing written; another reason: refused naming the
  recorded one. A `rollover_requested`, `retiring`, `retired` or `stopped` worker is never woken
  nor dispatched to (one shared `isGoneState`).
- The orchestrator issues `RETIRE` (`baton session retire <id>`) for a worker at
  `rollover_requested` or `retiring`, after RECEIVE, the day machine and the stop and before
  review / judge / ASK / DISPATCH. `session retire` runs under the gate lock: L6 `retiring`; the
  retrospective hook point (`policy.json` `retrospective_hook`, an absolute path run as
  `<path> <session id>`, no shell, 120 s; absent = recorded "not configured"; a failing hook is
  recorded and does not block); the adapter `stop` (skipped for a self-registered session
  without a handle); L6 `retired`. A rerun continues from the recorded state and never repeats a
  recorded hook; a stop that throws leaves `retiring` and exits 1. baton does not run
  /retrospective itself.

**Implementation notes (EPIC owner: PLAN, CLOSE_EPIC, R11; child 8 PR B).**
- The task model is unchanged. An EPIC owner is a worker whose own started tasks include an
  `epic`-type task. The worker order stays stop, CAN, rollover, WAIT; PLAN and CLOSE_EPIC are CAN
  actions. The verdict (`src/epic/model.ts`) is pure: no children (or a begun, unfinished plan) ->
  PLAN; an open child -> WAIT `task:<id>`; then per child: a closed child that recorded nothing to
  check (no `external_ref` and no `no-pr` label) -> WAIT `no_pr:<id>` (bt-rcq.43: an unread PR is not
  a computed precondition; a non-PR ref such as a Jira key, or the `no-pr` label, is a record made on
  purpose), PR open -> `pr:<n>`, closed unmerged -> `pr_closed:<n>`, unknown or unread ->
  `pr_unknown:<n>`; otherwise CLOSE_EPIC. Unreadable children
  -> WAIT `epic_unreadable:<id>` (never PLAN or CLOSE_EPIC, never a rollover). A merged-PR wait is a
  WAIT, not a STOP, and `decide` issues no `STOP epic_done`: after the close the worker holds nothing
  and ROLLOVER reason 1 applies. Decision (bt-rcq.13): an epic waiting on `pr_unknown:<n>` holds
  the worker no more than one waiting on `pr:<n>`. The epic is a held task, so reason 1 never
  applies; reason 2 (fresh near-context evidence) releases it and the successor reads the same
  facts and waits or closes. Only `epic_unreadable` and a due PLAN refuse a rollover.
- PLAN: closed-schema file, validated in full; `depends_on` names only earlier children. Under the
  gate lock the premise is re-read, the intent exec (hash) is written first, each child is created
  with a `baton_plan` metadata mark and an exec, then dependencies, then a done exec. A different
  hash is refused naming the recorded one; children the plan did not make supersede the action. A PLAN
  does not count toward the per-epic limit (it is the worker making its own subtasks), and a `planned` child is exempt from the "child
  of a worker-held epic" exclusion (the user-parked exclusion still applies). The owner
  works through its own children (bt-rcq.42): while it holds nothing except EPICs, its `next`
  returns `RUN baton task take <child>` for the first startable child its PLAN made (committed,
  open, unassigned, every blocker a closed child of that EPIC; the facts mark it `claimable`, and
  the input snapshot's `epic_action` is `take`, a CAN action for R11 (1)). `take` is the model's
  `handoff` to the owner itself, refused unless the child is an unassigned open planned child of an
  EPIC the session holds and the session holds nothing else; it is not an orchestrator DISPATCH, so
  the EPIC limit does not count it (a three-child EPIC whose owner plans and takes its children
  stays at 1, its own dispatch). The orchestrator does not dispatch a
  planned child at the worker cap (`no_capacity`): an EPIC is held, not worked, so its owner is
  idle and takes the child itself. `baton dispatch <child> --to <owner>` still accepts such an
  owner by hand.
- `baton epic close` re-verifies the same verdict under the gate lock, writes an intent exec, closes
  through the model (actor = the holder), writes the outcome exec; a rerun finishes the record, and a
  closed epic with no recorded intent is refused. `done --result ok` of a CLOSE_EPIC needs the epic
  closed. tick and notify re-decide an open ROLLOVER, PLAN or CLOSE_EPIC and supersede a stale one.
- R11 (1) reads `epic_action` in the input snapshot (plan/close = CAN, none = not, unknown or
  absent = unobserved); (2) passes only for `epic close` execs under an issued CLOSE_EPIC for that
  epic and fails for a close outside one or a WORK close of an epic; (3) is described below. R11 (4) is unchanged, so R11 as a
  whole is never a pass yet. PR state comes from `gh pr view --json state,mergedAt` (30 s); any
  failure is `unknown`.
- R11 (3), target and period. Basis: the user-approved goal sk-w6pc (2026-11-04), titled
  「EPIC を任された worker が、子 task の間で配車待ちにならずに EPIC の完了まで進む」, whose
  conditions hold 「試行する EPIC で」, (3) being 「orchestrator が配車やタスク作成の支援をしていいが、
  その回数は EPIC あたり3回以下にすること」. So the target is an EPIC given to a worker, and the count
  is over the EPIC's whole life: `report --since` does not window it. Every EPIC counts by default.
  A container EPIC (a bin for tasks that nobody holds) is left out only when the evaluator names it
  with `--container-epic <id>` (repeatable) and no worker ever held it; each one left out is listed
  with its id, count and reason (`leftOutContainerEpics`), and a named one that a worker held is
  counted and listed (`namedContainerButCountedAsWorkerHeld`). "Ever held by a worker" is read from
  L1, which is append-only (one function for the report and the dispatcher, `src/dispatch/held.ts`):
  a DISPATCH of the EPIC itself (issued and not superseded without a run, or a successful
  `dispatch <epic> --to ...` exec, also by hand), a PLAN for it (issued, or its execs), a CLOSE_EPIC
  issued for it, or a worker's issued action whose input snapshot lists it as a task of type epic.
  An L1 that cannot be read fails the report as a whole, so nothing is left out on a partial read.
- R11 (3), the counting EPIC. A task counts against the TOPMOST ancestor-or-self of type epic that a
  worker ever held, else its nearest epic (one function for the report and the dispatcher,
  `countingEpic`). Reason: a child EPIC created under a full EPIC must not start a new budget, while a
  parent nobody held (a bin) must not absorb its children's counts.
- R11 (3), the units (`src/report/support.ts`; support actions, not writes; each is 1):
  a dispatch (an issued DISPATCH not superseded, or a successful `dispatch` exec tied to none); a
  change of the worker holding a not-closed task (beads assignee history, also through nobody or the
  orchestrator); a task the orchestrator created under a held EPIC after it was first held (earlier
  ones fold into the first dispatch; with no dispatch each counts); a comment of the orchestrator on
  a not-closed task that a worker holds. The orchestrator is `orchestrator`, `baton-rebuild` or a
  session L1 shows with role orchestrator. Not counted: PLAN and baton's notifies (listed per EPIC,
  `planPerEpic`, `notifyPerEpic`; an automatic wake-up is not support), and automatic comments
  (`Row disposition:`, `merge_deploy:`, `<verb> by orchestrator` of the state wrappers). A
  never-held EPIC has no holder, so only its dispatches count.
- R11 (3), counted once: a dispatch with its handoff writes, comments until the holder's observed
  start, prompt and notify; a created task with its first dispatch and its comments until the holder
  starts it; a takeback, the change of worker and the successor's dispatch (but a dispatch that
  comes after a start or another change of worker counts apart). A comment after a
  dispatch whose start the events never show is not folded. A start counts for a dispatch only
  before the holder loses the task and before the task's next dispatch. A parent added or
  removed in the same second as a dispatch cannot be ordered; if that changes which EPIC the
  dispatch counts against, the dispatch is counted against none and R11(3) is unknown. So does an
  EPIC (held, or above or below a held one) whose `issue_type` or own parent changed after the hold;
  `beadsEvents.problems` names the EPIC and seq, and a count of 4 or more still fails. Other orders
  within one whole second are not resolved. Every unit lists its source records
  (`L1:<id>`, `beads:<seq>`), so a wrong fold can be found.
- R11 (3), what cannot be told is listed under `unattributed`, never dropped: a comment or create on a
  held subtree by an actor that is none of the orchestrator, a session L1 shows as a worker, or the
  assignee of that very task (or has no name), an
  orchestrator comment on a task with no worker holder or a closed one while the EPIC is open, and
  other orchestrator writes there that fold into no unit.
- R11 (3), inputs and verdict. `report --beads-events <file>` takes the NDJSON of `bd events export`.
  Absent, unreadable, a malformed or incomplete row, a sequence that does not run from 1 without a
  gap (a trimmed journal), a dispatched task or worker-held id that does not appear, or a latest
  event more than 60 s older than the latest successful L1 exec that writes the store: unknown,
  never 0. The export must therefore be taken after the last record. A cut-off that drops only
  comments (nothing L1 records) cannot be detected. Automatic comments are not counted but listed
  under `excludedAutomatic` (`ref`, `epic`, `task`; each `epics.<id>` also shows how many items of
  this list and of `unattributed` are its own, and when its value is unknown, `unknownBecause`
  names the reasons). A `delete` row (`issue` null) is valid: the deleted task keeps its last
  recorded state, so a delete lowers no count. The evaluator can declare any that was
  support.
  `--unrecorded-support <epic>=<n>` (repeatable) is the declaration of support the records do not
  count (chat, SendMessage, herdr text, and unattributed items judged to be support). ONLY the
  evaluator passes it, together with the transcript evidence; the orchestrator never passes it to
  grade itself. It is reported apart from the recorded count (a declared 0 is not "not declared").
  A counted EPIC fails at recorded + declared >= 4; below that a held EPIC is unknown unless declared
  and the events are complete. Any fail fails; else any unknown is unknown; else pass. An EPIC that
  an unattributed or excluded-automatic item names stays listed after it is moved under another
  EPIC. A declaration of 1 or more that no counted EPIC takes makes it unknown, never a pass (one
  naming a left-out container does not).
- The dispatch limit (`epicLimit`, 3) applies to each EPIC over its whole life. An EPIC listed in
  `containerEpics` of `dispatch-policy.json` is limited per sliding window instead
  (`epicWindowHours`, 24), unless a worker ever held it. `next` never dispatches a listed EPIC
  itself; a `baton dispatch` of it by hand has the lifetime limit, because it gives the EPIC to a
  worker. The limit counts
  successful dispatches in L1 (a change of worker is a dispatch there) against the same counting
  EPIC; a PLAN is not counted. Dispatching an EPIC itself counts what its child EPICs already used.
  It does not read task creations or comments (they are not in L1), so the report's count can be
  higher than what the limit counted. The dispatcher also uses the current parent links while the
  report uses the links as of each record, so after a child EPIC is moved out of a full EPIC the
  dispatcher can allow more than the report counts. A `containerEpics` that is absent, unreadable or not an array
  of valid ids lists nothing. At a lifetime limit `next` returns `WAIT epic_dispatch_limit`, names
  each such EPIC with its count, prints no reset time and promises no wake-up: the orchestrator
  judges it. A container EPIC at its limit prints when the oldest counted dispatch leaves the window.

**Implementation notes (pilot scope; bt-rcq.9 preparation).**
- `dispatch-policy.json` `scopeLabel` (§6 step 3, O7): only tasks carrying the label are in the
  dispatch queue. `ineligibleReason(task, scopeLabel)` is the one place: `next`, `baton dispatch`
  (refused with `out of scope`, nothing written), tick, notify and the R14 snapshot all use it, so a
  wake-up is never issued for an out-of-range task. Unset = no scope (today's behaviour). A value that
  is not a plain label, or a policy file that is present but unreadable or corrupt, fails closed
  (nothing is in range); a missing file is no scope. The label must be on the task itself; a child
  does not inherit it from its epic (a PLAN's children need it in the plan file).
- Dispatch order (bt-2sh.10): among the eligible tasks `DISPATCH` takes the highest priority first
  (the smallest beads priority number), then the id order. A task whose priority cannot be read
  counts as P2, the beads default. A task held back by the EPIC limit or by usage throttling is
  skipped for the next one in the same order.
- PLAN as built (fix of the PR B note above): a child is first created with a pending mark
  (`baton_plan_pending`), not yet dispatchable; once every child exists and every dependency is
  persisted a commit phase sets `baton_plan` (what makes it a `planned` child), and only then is the
  done record written. A plan that stops half way leaves its children ineligible, and the same file
  sent again finishes it.

## 4. Verification policy

Following sk-9rop: formal models check designs before code and check the code
by replay; the runtime decision is the TypeScript `decide()`.

Formal model (FSL at a pinned version, upgraded only by an explicit task;
Quint if FSL cannot express a model or its pinned version breaks):
- task transitions (port of `status_rules.fsl`, I1–I10);
- worker session lifecycle with the rollover predicate and resume;
- orchestrator day start / day end step machine and the rollover flag;
- request lifecycle (states only; intervention counting is in `audit`).
Replay conformance (`decide()` vs model over all reachable states × actions)
runs in CI, unlike today where `conform.ts` is manual.

Tests only where risk or churn is high:
- `decide()` as table-driven cases per role (the core of B);
- adapter `send` and `resume` (env restore) against a fake runtime;
- `audit` matching (false positives and misses);
- task-store write wrapper against a scratch beads DB.

No tests for prose, CLI help text, thin pass-through wrappers or trivial lib.
No wall-clock timing tests (the clock is injected), so no load-only failures
like sk-e1pc.29 or sk-pi52. Target: the whole suite runs in under 2 minutes.

Review target (user instruction, 2026-11-27T13:00Z): design changes are
expressed as changes to the formal models in `spec/`, verified with the
pinned checker, and review covers the models and their verification results,
not the prose of this document. The prose follows the models.

## 5. Repository layout and boundary with the skills repo

Repository: `baton`, planned private GitHub remote under the user's account,
created by the orchestrator when the first code needs a PR.

```
src/core/        decide() per role, action kinds, state machines
src/store/       task store port + beads
src/runtime/     adapter port + herdr/ + claude-headless/ + codex/
src/log/         action log, session record, audit, report
src/classify/    Jev port and the LLM-judgment step
src/rules/       decision rule store
src/telemetry/   collector configuration for L7 and its readers
src/cli/         baton next | done | tick | audit | report
spec/            FSL models + replay conformance
skill/           a thin SKILL.md (en + ja): "run baton next and do what it prints"
docs/design/     this spec
```

Stays in the skills repo (not moved): bash guard, sanitize hook, retrospective,
Jev judge scripts, apm deployment.

Current couplings (to change only after the freeze is lifted, as child tasks):
- bash guard `lib/watcher_launch.ts` and `lib/herdr_read.ts` name current-skill
  scripts (`bd_watch`, `bd_patrol`, `pane_read`);
- retrospective `scripts/launch.py` registers its fork in the current dispatch
  registry → switch to L6;
- sanitize hook dispatches bash guard on the Bash matcher; baton adds no
  parallel hook (it reads transcripts instead).

Japanese counterparts (`*-ja.md`) live next to each English document.

## 6. Migration order

1. **Ledger and spec acceptance**: O1–O8 resolved (§7).
2. **Core in isolation**: children 1–4 (§8) against a scratch beads DB only.
3. **Pilot**: baton drives one real worker on baton's own child tasks; the
   current orchestrator dispatches everything else. Pilot tasks carry label
   `baton` and baton writes keep I1–I10, so the current sweeps see normal states
   (O7).
   **Self-hosting rule** (baton develops baton): the baton that runs is a
   pinned release (a tagged build installed outside the repo), never the
   worktree being edited. A change reaches the running baton only after its
   models verify, its tests pass and it is merged and tagged; switching the
   running release is a `RUN` step at day start. If the running baton fails,
   the previous tag is restored, and the current skill (frozen, not retired
   until §6 step 7) remains the fallback for driving the fix.
4. **Acceptance of the collection path**: the evaluator accepts L1–L7 as
   records. Observation starts here (no backfill; sk-3lo7.11 only as baseline).
   Pilot exception (orchestrator, 2026-12-02): the pilot's acceptance covers L1–L6 and starts no
   collector (S9 records `not_configured`); acceptance of L7 and the collector is an item of the
   cutover (child 10, with the trigger form O5).
5. **Orchestrator on baton**: day start/end and `tick` replace the current
   periodic check one for one, in the orchestrator's own trigger setup, not in
   the frozen skill files (O4, O5).
6. **Cutover per DB**: default DB first, work DB later, after the initial
   evaluation (2 weeks / 20 requests) passes R1–R16 or the evaluator names the
   gaps.
7. **Retire the current skill** and change the skills-repo couplings after the
   freeze is lifted.

## 7. Open items and their resolution

The orchestrator decided O1–O8 on 2026-11-27 (comments on EPIC sk-v3qi and on the child tasks); no
human gate was needed. A later user decision on the same subject takes
precedence over an earlier one.

| Item | Question | Resolution |
|---|---|---|
| O1 | ledger rule sk-s2b0 (formal spec as runtime source) vs sk-9rop | follow sk-9rop (the later user decision): formal model for pre-verification and conformance, runtime `decide()` in TypeScript. Child 1 is not held. The orchestrator supersedes sk-s2b0 in the ledger before cutover (child 10). |
| O2 | value of `orchestrator_midday_rollover`: H vs sk-3lo7.5.8 | `prohibited` (the sk-3lo7.5.8 prohibition is later than H). R12's spacing and daily-limit rows do not apply for now; K is covered by the structured handoff at day start. |
| O3 | does the decision ledger move into baton | until cutover baton reads the current ledger read-only; whether to move it is decided in child 10. |
| O4 | who lifts the freeze for the skills-repo couplings and the trigger change | the orchestrator, when child 10 starts. The minimum changes the rebuild needs (`watcher_launch.ts`, `herdr_read.ts`, `launch.py`, the periodic trigger) are within the user's rebuild instruction; anything beyond becomes a gate then. |
| O5 | form of the periodic trigger for `baton tick` | decided when child 10 starts; during the pilot (child 9) `tick` is run by hand. If the chosen form does not fit A's "no new cron", it becomes a gate. |
| O6 | independent evaluator | codex-audit (as for contract v1). |
| O7 | current sweep/patrol alerts on pilot tasks | accepted as noise; only their count is recorded. |
| O8 | the local OpenTelemetry collector for L7 is a resident process: does it conflict with A's "no new standing/log/mirror task or cron"? | not in conflict (orchestrator, 2026-11-27): it is a process, not a task or cron. It is started at day start (S9) and stopped at day end (E7); no cron is created for it. |

## 8. Child tasks (ordered)

1. Core: L1 action log, L6 session record, `baton next/done`, beads store port,
   worker task lifecycle; FSL model of task transitions with replay conformance in CI.
2. Runtime adapter port and the Herdr adapter (create, send, state, resume with env, stop, notify).
3. `baton tick` and `baton audit` (stall origins, transcript matching, intervention matching; R3, R6, R10, R13–R15).
4. Request lifecycle, `RECEIVE`, L7 telemetry collection, and `baton report` for R1–R16.
5. Orchestrator loop: dispatch, notify-and-pull, throttling.
6. Gates (template, answer tokens), decision rule store, `RULE_REVIEW`, the decision ladder (Jev port with thresholds, LLM-judgment step).
7. Day start / day end machines, orchestrator rollover flag, structured handoff.
8. Worker rollover predicate, retire, EPIC `PLAN`/`CLOSE_EPIC`, retrospective hook point.
9. Pilot and acceptance of the collection path (§6 steps 3–4).
10. Cutover per DB and skills-repo coupling changes (after the freeze is lifted).

First thing to build: child 1. Every row in §1 is counted from L1/L6 plus
existing records (L2, L3); children 3 and 4 add the computations.

## Appendix A. Day start and day end steps

Each step: one action; result set; fixed next step. Failure after the stated
retries → `REPORT` on the lifecycle task and stop at that step (the next `tick`
retries from it; while the periodic trigger is off, from E7 until S9, the
next day start retries it).

Day start:

| Step | Action | Results → next |
|---|---|---|
| S1 | read the predecessor's structured handoff | ok → S2; missing → S2 with a `REPORT` |
| S2 | `RUN` release of the preceding lifecycle stop record (`day_end` or `away`), whether its shutdown completed or not, so workers get CAN actions again | ok / none → S3 |
| S3 | `RUN` audit from the last cursor (catch-up of L2/L3 since day end) | ok → S4 |
| S4 | `RUN` wake-due and overdue listing | ok → S5 |
| S5 | `RUN` usage read (L5) | ok → S6; over limit → S6 with throttling set |
| S6 | `RUN` adapter `resume` for each stopped worker in L6 (one per action); a resumed session that is `absent` again at the next check counts as a failed attempt | ok → next worker; failed ×3 → `REPORT`, next worker; none left → S7 |
| S7 | if rollover pending: `ROLLOVER` successor start and old-session retire | ok → S8 |
| S8 | consume each handoff item (one action each) | all consumed → S9 |
| S9 | enable the periodic trigger for `tick` and start the L7 telemetry collector | ok → S10 |
| S10 | `REPORT` day start | → `running` |

Day end:

| Step | Action | Results → next |
|---|---|---|
| E1 | `RUN` create the lifecycle record of kind `<k>` (`day_end`; `away` in away mode). It replaces any record already active (day end entered from away replaces `away` with `day_end`), so at most one record is active | ok → E2 |
| E2 | the lifecycle record of kind `<k>` (`day_end`, or `away` in away mode) makes every worker's `decide()` return `STOP <k>` at its next `next`; `notify` each worker that is `idle` now, except a worker whose last action is already `STOP <k>` issued under this record instance (L1 records the record id) (a `working` worker is not interrupted: it reaches `STOP <k>` after its current action's `done`) | ok → E3 |
| E3 | for each worker the adapter reports `absent`: mark it `stopped` in L6 at once. For each worker whose last action is `STOP <k>` (the same kind as the record) and whose adapter `state` is `idle`: `RUN` adapter `stop`, which confirms `absent`, then mark it `stopped` in L6 (by `tick`, max 30 min) | all stopped → E5; timeout → E4 |
| E4 | `REPORT` the workers not confirmed `absent`; their L6 state stays as it is (never `stopped`), so S6 does not resume them; their open items go into the handoff | → E5 |
| E5 | `RUN` usage record | ok → E6 |
| E6 | write the structured handoff (all open items) | ok → E7 |
| E7 | disable the periodic trigger and stop the L7 telemetry collector | ok → E8 |
| E8 | `REPORT` day end | → `off` |

S6 resumes only sessions whose L6 state is `stopped` (set by E3 after a
confirmed `absent`). A session left in another state by E4 is handled by the
ordinary rules at day start (adapter `state` decides: `absent` → mark stopped
and resume; still running → treat as working).

Away mode = E1–E4 with `<k>` = `away`; where E3 or E4 would go to E5, away
mode goes to state `away` instead (E5–E8 are skipped, the periodic trigger
stays enabled). Return = S2 (releases the `away` record) then S3–S6, then state
`running` (S7–S10 are skipped).

Pause mode (bt-yjg) = E1–E4 with `<k>` = `away` (the workers get `STOP away`); where E3
or E4 would go to E5, pause mode goes to E7 instead (E5, E6 and E8 are skipped: no usage
record, handoff or day end report), and E7 ends in state `paused` instead of E8. Resume =
S2 (releases the `away` record), S3–S6, then S9 (enable the trigger and the collector) and
S10, then state `running` (S1, S7 and S8 are skipped). A resume on another day than the
pause began is a day start from `paused`: S1–S10 (S1 finds no handoff). `paused` is left only
by these two; a day end, away or return never starts from it.
