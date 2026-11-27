# baton design spec

Status: draft for the rebuild EPIC (task sk-v3qi.1). Japanese: [spec-ja.md](spec-ja.md).

## 0. Scope, sources and the one idea

baton replaces the `herdr-tab-orchestration` skill (the "current skill") with a
small program. The one idea:

> An agent never decides what to do next. `baton next --as <role>` reads the
> task store, the session runtime and baton's own logs, and prints exactly one
> action from a closed set, with the exact command lines to run and the result
> values it accepts. The agent runs it and reports with
> `baton done <action-id> --result <value>`. Free judgment is allowed only
> inside the work content of a `WORK` action (writing code, reading,
> reviewing), and in one logged fallback (see §3.5).

Goal sources (read through beads and the decision ledger; quoted by id):

| Id | What it says (short) |
|---|---|
| A: autonomy-contract-v1 (task sk-mp6g, ledger lr-mwfaux5hlphd, lr-mwcc9q8ojwhj) | per parent request: first-request success and zero-intervention acceptance ≥99%, all human interventions counted (≤1 per request), stall-to-progress p95 ≤15 min, cost and safety limits, independent evaluator; no new standing/log/mirror task or cron; no backfill |
| B: task sk-wrmn | follow fixed procedures (script output → fixed next step) and reach the required state without judgment |
| C: gate sk-w6pc | a worker owns an EPIC end to end; 5 conditions |
| D: ledger lr-mwwtf7u4z0cd | design choices are made by the orchestrator from the autonomy goal; never pick an option that adds user effort |
| E: task sk-2izp | no resident watcher: notify on change, pull the content, periodic check as backstop |
| F: task sk-hr8 | user answers are never missed; approval requests do not overflow |
| G: task sk-3lo7 | Claude usage below target without less work; Codex does what Codex can |
| H: ledger lr-mwfblgkcd6ap | orchestrator rollover: ≥3 h apart, <5/day (≤8 allowed), wait ≤3 min, 0 dropped |
| I: ledger lr-mwk57kgslwkc, lr-mwk57o5guctf | worker rollover only when (1) nothing can progress or (2) auto-compaction is provably near; never stop dispatch because of context size |
| J: user tab answer on sk-v3qi.1, 2026-11-27T12:18Z | the session runtime is pluggable; the core does not assume Herdr |

Verification stance: ledger rule sk-9rop (a formal model is for pre-verification
and replay conformance; the runtime decision is a TypeScript function). The
conflicting rule sk-s2b0 is an open item (§7).

## 1. Goals as measurable requirements

Every row is counted from a record that a script or the harness writes, never
from an agent's self-report. UNKNOWN or unobserved never counts as a pass.

Records (all exist without a new cron or standing task):

- **L1 action log**: `actions.jsonl`, append-only, written only by the baton CLI
  (`next` writes `issued`, `done` writes `result`). Fields: action id, role,
  session, task, kind, command lines, issued_at, result, done_at.
- **L2 session transcripts**: the harness's own per-session transcript files
  (Claude Code JSONL; Codex session logs). Written by the harness, not the agent.
- **L3 task store**: beads events and comments (assignments, status, gates,
  user answers, user-feedback labels).
- **L4 runtime snapshots**: the state the runtime adapter reported at each
  `next` (written into L1 as the action's input).
- **L5 usage**: the harness usage figures baton reads at each `next` (written
  into L1); monthly invoices for metered LLM cost (human-held source).

The unit is one parent user request (A). The **request record** is the parent
beads task labeled `request`; children, workers, sessions and retries do not
add to the denominator.

| # | Source | Requirement | What is counted | Record | Evaluator |
|---|---|---|---|---|---|
| R1 | A | first-request success ≥99% | requests accepted against their original acceptance criteria without a re-request | L3 (request close + acceptance comment) | independent evaluator |
| R2 | A | zero-intervention on-time acceptance ≥99% | requests accepted before the original due with intervention count 0 | L3 + R3 count | independent evaluator |
| R3 | A | all human interventions ≤1 per request | every user decision, approval, proxy operation, nudge, gate answer and legitimate wait, tagged with the request | L3 (gate tasks, user comments, tab answers recorded verbatim) | baton report, checked by evaluator |
| R4 | A | unnecessary interventions 0; re-confirmation of an adopted equivalent decision 0 | interventions whose question had a matching precedent or rule at ask time | L3 gate + precedent lookup recorded in L1 | evaluator |
| R5 | A | rule-ization review after each human decision 100% | human decisions with a recorded review outcome (rule / no rule + reason) | L3 | evaluator |
| R6 | A | stall-to-progress p95 ≤15 min, all ≤60 min | time from the first `next` that returns a CAN action for a role whose session is not running it, to that action's `issued`→`started` | L1 + L4 | baton report |
| R7 | A, G | Claude weekly ≤90%; unplanned quota/budget stop 0; metered LLM ≤ USD 3000/month | usage at each `next`; stops recorded as `QUOTA_STOP` | L5, L1 | evaluator |
| R8 | A, G | cost per accepted request ≤ baseline | Claude/Codex usage per request incl. supervision, rollover, retries; baseline = sk-3lo7.11 (comparison only, no backfill) | L5 per action, L3 | evaluator |
| R9 | A | user harm, serious permission overreach, unrecoverable destruction, secret leak, work-data leak: each 0 | incidents | L3 (user-feedback), L2 | evaluator |
| R10 | B | no agent judgment outside `WORK` | (a) off-table state-changing commands in L2 that match no issued action = 0; (b) fallback-judgment events (§3.5) counted and falling week over week | L1 vs L2 by `baton audit` | baton audit, checked by evaluator |
| R11 | C | EPIC owner 5 conditions: stops while a child is CAN = 0; waits instead of judging completion when no child is left = 0; orchestrator dispatch/task-creation help ≤3 per EPIC; stops only for EPIC done / user gate / PR merge; tokens per child task not rising | `WAIT` actions issued while another CAN existed for the same owner; orchestrator actions tagged with the EPIC | L1, L3, L5 | baton report |
| R12 | H (scope: see §7 O2) | rollover ≥3 h apart; <5/day (≤8); wait ≤3 min; dropped work 0 | `ROLLOVER_*` actions; handoff items not re-issued by the successor | L1, structured handoff | baton report |
| R13 | I | worker rollover only for reason 1/2; dispatch never stopped for context size | rollover actions with their computed reason; `DISPATCH` withheld with reason "context" = 0 (no such reason exists in code) | L1 | baton audit |
| R14 | E, G | no resident watcher; empty wake-ups 0 | wake-ups that end in `WAIT` with no new event | L1 | baton report |
| R15 | F | user answers never missed | user comments/answers on L3 with no action referencing them within one `next` cycle | L3 vs L1 | baton audit |
| R16 | A | no new standing/log/mirror task or cron | count of crons and standing tasks before and after cutover | the orchestrator's cron list, L3 labels | evaluator |

Evaluation periods follow A without change: initial 2 weeks / 20 requests;
formal last 100 requests + 4 weeks + one month of cost + 7 days after
acceptance; 20 recovery events, at least 5 natural, natural and injected
counted apart. Observation starts only after real deployment and acceptance of
the collection path (§6).

## 2. Keep / discard / rebuild for the 25 current mechanisms

"Keep" = keep as a reference (read it when building; nothing is copied blindly).
"Rebuild" = the function stays, the mechanism is redone inside baton.
"Discard" = no counterpart in baton. Evidence cites the inventory (§2 issues,
§5 gap table, columns A–G).

| # | Mechanism | Verdict | Becomes | Evidence |
|---|---|---|---|---|
| 1 | tab dispatch recipe | rebuild | `DISPATCH` action + runtime adapter `create` | 650 lines of prose in SKILL.md; gap B ○ (steps skipped, sk-i91q, sk-qb9r) |
| 2 | agent_prompt input | rebuild | adapter `send` with busy/placeholder retry in code | busy retry exists only in prose (survey §1); placeholder misread sk-i91q; sk-e1pc.6 |
| 3 | dispatch registry / resume | rebuild | baton session record + adapter `resume` that restores env | env lost after restart sk-hr8.57, sk-fhb6 (recurred today); sk-cvm3, sk-e1pc.23, sk-iygf, sk-u5qq; gap A ○ (p95 15 min) |
| 4/5 | beads messaging, bd_watch, SendMessage | keep (reference only) | baton adopts sk-2izp's target model natively: notify on write + pull + one periodic backstop | mid-rebuild under sk-2izp (frozen); empty wake every 25 min (gap E ○, G ○) |
| 6 | bd_status wrapper + FSL | keep rules, rebuild code | `core/task.ts` transition function; invariants I1–I10 ported; replay conformance in CI | rules centralised fit B; but 63 of 85 commits are fixes; conform.ts is manual |
| 7 | bd_ask / gate / precedent / ledger | rebuild (minimal) | gate from a fixed template; exact-key precedent lookup; ledger read-only (O3) | 5,883 + 10,143 test lines; asking is easy so approvals overflow (sk-hr8); gap A ○ D ○ |
| 8 | approval judge | discard | nothing; approvals never go to a classifier | withdrawn after 2 false allows; A forbids restarting sk-yqaf.12.17 |
| 9 | day start / away / day end | rebuild | step machines in code (§3.2), one step per `next` | gap A B D ○; sk-wrmn, sk-xrpa, sk-baau, sk-t0pb, sk-kned; day-start-end.md 124 commits |
| 10 | orchestrator rollover + measurement | rebuild | `ROLLOVER_*` steps at day start; structured handoff (JSON items, not prose) | sk-wrmn (agent judged the hold), sk-ief1 (free-text handoff dropped a request); gap A B D G ○ |
| 11 | worker rollover | rebuild | reason 1 = `next` has no CAN action for the worker; reason 2 = harness threshold evidence | prose "genuinely no actionable work" (survey §6); I |
| 12 | retire + retrospective fork | rebuild retire; retrospective stays in the skills repo | `RETIRE` action = adapter `stop` + record; retrospective is called through one hook point | 10 bugs; retrospective is a separate skill |
| 13 | cron precheck / 5-min / hourly / usage | rebuild | the one periodic check runs `baton next --as orchestrator`; precheck facts become `next`'s state read | 62 commits (46 fixes); hand-written cron prompts 89 revisions; output is "a hint, it still runs every step" (survey §4) |
| 14 | patrol / sweep / digest / archive / stale | discard as mechanisms | stall and orphan detection become rules inside `next` | bd_sweep 101 of 131 commits are fixes; budget overruns sk-98b1, sk-4bxr, sk-8rbq |
| 15 | usage gate / opus slots / throttling | rebuild | deterministic dispatch limits in `next`; a direct user request is never throttled | rule 6 stopped a direct user request (sk-ief1); gap A G ○ |
| 16 | merge_deploy + deploy hold | keep (reference) | `MERGE` action only; skill deployment stays in the skills repo | sk-e1pc.60; deployment is specific to the skills repo |
| 17 | two orchestrators + support | rebuild later | one baton instance per profile/DB; cross-profile support as a fixed action; deny patterns + human gate, no LLM vote | support_request 1,048 lines with a `claude -p` 3-vote judge; gap C ○ |
| 18 | EPIC ownership | rebuild | worker `next` covers "create child task" and "close EPIC" as actions; R11 counts C | sk-hr8.75; 26 EPIC bugs; gap C ○ |
| 19 | dependency removal / audit | discard | none | appears in no goal (gap table: all –); 3,852 + 6,384 test lines |
| 20 | codex exec | keep | a runtime adapter (`codex`) and a review runner | G needs Codex; flaky timeout tests sk-l5hf, sk-e1pc.56 |
| 21 | preparation sub-agents | discard | deterministic template filling by `next` | sub-agents skip steps (sk-93s.63); gap B ○ |
| 22 | telemetry | discard | none | appears in no goal (gap table: all –) |
| 23 | behavior-review hook / Jev | keep outside | stays in the skills repo; baton uses Jev only through its classifier port (§3.5) | gap B ○ G ○; sk-id6.6.55 NOT_ACCEPTED |
| 24 | common lib | discard | baton's own small lib on the Deno standard library | no goal; copy-paste risk |
| 25 | rule precedence / dev conventions | discard prose; keep a short contributing guide | precedence lives in code order of `next` | precedence prose itself asks for judgment (gap B △) |

Discarded: #8, #14 (as separate scripts), #19, #21, #22, #24, #25 (prose).

## 3. Minimal skeleton

### 3.1 Parts

```
agent ──runs──▶ baton CLI ──reads/writes──▶ task store (beads)
                    │                         
                    ├──drives──▶ runtime adapter ──▶ Herdr | headless Claude | Codex | …
                    ├──appends─▶ action log (L1)
                    └──reads───▶ transcripts (L2), usage (L5)
```

- **baton CLI** (Deno, TypeScript). `next`, `done`, `audit`, `report`,
  `notify`. The decision is one pure function
  `decide(state) -> Action` per role; I/O is outside it.
- **Task store port**: beads first (`bd ... --json`, BEADS_DIR/ACTOR from the
  session record). All writes go through baton so it can `notify` the reader.
- **Runtime adapter port** (requirement J):

  | Operation | Contract |
  |---|---|
  | `create(spec)` | start a session with cwd, env, model, agent definition, prompt file; returns a handle; idempotent per session id |
  | `send(handle, file)` | deliver a prompt; owns busy/placeholder detection and the retry schedule; returns `delivered` / `busy_timeout` / `dialog` / `gone` |
  | `state(handle)` | `absent` / `starting` / `idle` / `working` / `dialog` / `exited` / `unknown` |
  | `resume(handle)` | restart a stopped session with the env, model and agent definition from the session record (fixes the env-loss bug class sk-hr8.57, sk-fhb6) |
  | `stop(handle)` | stop and confirm `absent` |
  | `notify(handle, text)` | a short "something changed" signal (no content) |

  First adapter: Herdr. Then headless Claude and Codex. The core never names a
  runtime.

### 3.2 State machines

**Request** (parent user request):
`received → planned → working ⇄ waiting_human → awaiting_acceptance → accepted | rejected`.
Every entry into `waiting_human` is an intervention (R3). `rejected` re-enters
`planned` and keeps the original due date (A: no reset).

**Task** (beads statuses kept): `open → hooked → in_progress ⇄ blocked → closed`;
`deferred` only for a human-held wait. Invariants I1–I10 of the current
`status_rules.fsl` are kept (e.g. I1 hooked/in_progress ⇒ agent assignee; I4
open blocker ⇒ blocked).

**Worker session**:
`planned → starting → working ⇄ waiting → rollover_requested → retiring → retired`,
plus `stopped → resuming → working` (day end / runtime restart). `waiting`
always names its wake source (a task id, a gate id, a PR); a `waiting` worker
with a CAN action is a defect counted by R11.

**Orchestrator**:
`off → day_start → running ⇄ away → day_end → off`. Rollover happens only in
`day_start` (the predecessor writes the structured handoff at `day_end`; the
successor consumes every item before `running`). Mid-day rollover stays
human-prohibited (sk-3lo7.5.8); see O2.

Day start and day end are fixed step lists in code. `next` returns one step at
a time; each step has a closed result set and a fixed next step for each result
(retry count, then `REPORT` to the request or a gate).

### 3.3 Script output → fixed next step

The agent sees only `baton next` output. Every output names its follow-up.

| `next` prints | Agent does | Then |
|---|---|---|
| `RUN <id>` + command lines + result set | run the lines exactly | `baton done <id> --result <one of set>` |
| `WORK <id> <task>` + acceptance criteria | do the work content (the only free-judgment zone) | `baton done <id> --result done|blocked:<task>|question` |
| `WRITE <id> <template>` + fields | fill the free-text fields (comment, report, gate body) | `baton done <id> --file <body>`; baton posts it |
| `WAIT <id> <wake source>` | run the one printed wait command (blocks until notify or timeout) | `baton next` again |
| `ROLLOVER <id>` / `RETIRE <id>` | run the printed lines, then end the turn | none (successor or nothing) |
| `ASK <id> <gate template>` | fill the four gate parts from the printed facts | `baton done <id> --file <body>` |
| `STOP <reason>` | end the turn | none |

Inside baton, every tool exit code maps to a fixed action (examples):

| Event | Fixed next action |
|---|---|
| adapter `send` → `busy_timeout` | `RUN` the same send again after the coded back-off, at most 3 times, then `REPORT` with the evidence |
| adapter `state` → `dialog` | match the dialog against the session's allow list; match → `RUN` the answer; else `ASK` a human gate |
| adapter `state` → `unknown` | classify the screen with Jev (§3.5); low confidence → `WAIT` one cycle and re-read |
| beads write fails | retry once, then `REPORT` with stderr |
| a worker's task gets an open blocker | `RUN bd block …` for that worker; its `next` becomes `WAIT <blocker>` |
| user comment arrives on a task | first `next` of its owner returns an action referencing it (R15) |
| context near threshold with evidence | worker `ROLLOVER`; orchestrator: none until day start |

### 3.4 Agent duties vs script duties

| Agent (LLM session) | baton (script) |
|---|---|
| run printed commands exactly | choose the next action |
| do the work content of `WORK` | dispatch, slot and model choice, throttling |
| write free text for `WRITE` / `ASK` | gate templates, precedent lookup, budget accounting |
| report results with `done` | session lifecycle, resume, env, retry |
| | notify on writes; periodic backstop |
| | logs, audit, metrics report |

### 3.5 Decision routing

| Decision | Route | Fallback on error |
|---|---|---|
| next task, assignee, slot, model, throttling | deterministic | n/a |
| is this a repeat of an answered question | deterministic (exact key on gate template fields) | none: a miss means a new gate, counted by R4 |
| approval of a tool/dialog | deterministic allow list, else human gate. Never a classifier | n/a |
| worker rollover reason 1/2 | deterministic (no CAN action; harness threshold evidence; UNKNOWN → continue) | n/a |
| screen state when the adapter says `unknown` | Jev yes/no with threshold | below threshold or wrong: re-read next cycle; reversible |
| map a free-text user reply to a gate option | Jev with threshold | below threshold: fallback judgment (below) |
| anything else | **fallback judgment**: `next` returns `WORK` with kind `judge`, logged as a judgment event | counted by R10(b); each event becomes a candidate rule |

Jev is used only for reversible, low-risk classification (ledger sk-7jgj allows
it). Accuracy is measured from L1: every Jev call is logged with its
probability; a misclassification is detected when the next state contradicts
it (e.g. "idle" then `send` returns `busy`), and an independent evaluator
labels a sample. No user labeling (it would cost interventions).

**Measuring "no judgment"**: `baton audit` reads L2 for each session and
matches every state-changing command (task-store writes, runtime commands,
`git push`, `gh`) to an issued action in L1. Unmatched = off-table (R10a).
`audit` runs inside every orchestrator `next` from a cursor, so it needs no
cron. It starts as detection only; enforcement (a hook denying unmatched
commands) is a later decision after measurement.

## 4. Verification policy

Following sk-9rop: formal models check designs before code and check the code
by replay; the runtime decision is the TypeScript `decide()`.

Formal model (FSL, pinned version; Quint as the alternative if FSL blocks):
- task transitions (port of `status_rules.fsl`, I1–I10);
- worker session lifecycle including rollover and resume;
- orchestrator day start / day end step machine;
- request lifecycle with the intervention budget (R3).
Replay conformance (`decide()` vs model over all reachable states × actions)
runs in CI, unlike today where `conform.ts` is manual.

Tests only where risk or churn is high:
- `decide()` as table-driven cases per role (the core of B);
- adapter `send` retry and `resume` env restore against a fake runtime;
- `audit` matching (false positives and misses);
- task-store write wrapper against a scratch beads DB.

No tests for: prose, CLI help text, thin pass-through wrappers, trivial lib.
No wall-clock timing tests (inject the clock), so no load-only failures like
sk-e1pc.29, sk-pi52. Target: the whole suite runs in under 2 minutes.

## 5. Repository layout and boundary with the skills repo

Repository: `baton`, planned remote `ikasam/baton` (private), created by the
orchestrator when the first code needs a PR.

```
src/core/        decide() per role, action kinds, state machines
src/store/       task store port + beads
src/runtime/     adapter port + herdr/ + claude-headless/ + codex/
src/log/         action log, audit, report
src/classify/    Jev port
src/cli/         baton next | done | audit | report | notify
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
  registry → switch to baton's session record;
- sanitize hook dispatches bash guard on the Bash matcher; baton adds no
  parallel hook (it reads transcripts instead of hooking).

Japanese counterparts (`*-ja.md`) live next to each English document.

## 6. Migration order

1. **Ledger and spec acceptance**: orchestrator resolves O1–O3.
2. **Core in isolation**: build children 1–4 (§8) against a scratch beads DB
   only. No real work.
3. **Pilot**: baton drives one real worker on baton's own child tasks; the
   current orchestrator still dispatches everything else. Tasks are partitioned
   by label `baton` so two systems never drive one task.
4. **Acceptance of the collection path**: the evaluator accepts L1/L2/L3 as
   records. Observation starts here (A: no backfill; sk-3lo7.11 only as baseline).
5. **Orchestrator on baton**: day start/end and the one periodic check move to
   `baton next`. The existing periodic cron is replaced, not added to (R16).
6. **Cutover per DB**: default DB first, work DB later, after the initial
   evaluation (2 weeks / 20 requests) passes R1–R16 or the evaluator names the
   gaps.
7. **Retire the current skill** and change the skills-repo couplings — after the
   freeze on the current skill is lifted.

## 7. Open items

For the orchestrator (not human gates):
- **O1** treatment of ledger rule sk-s2b0 (formal spec as runtime source), which
  contradicts sk-9rop (followed here).
- **O2** H's rollover targets assume mid-day rollover; sk-3lo7.5.8 keeps mid-day
  orchestrator rollover human-prohibited. The spec allows rollover only at day
  start and applies R12 to worker rollover and day-start handoff. The conflict
  is not resolved here.
- **O3** whether the decision ledger moves into baton or stays in the current
  skill's store (read-only from baton until decided).
- **O4** who lifts the freeze for the skills-repo coupling changes (§5) and when.
- **O5** confirm that replacing the existing periodic cron one-for-one meets
  the "no new cron" rule of A.
- **O6** identity of the independent evaluator for the baton trial.

## 8. Child tasks (ordered)

1. Core: action log, `baton next/done`, beads store port, worker task lifecycle;
   FSL model of task transitions with replay conformance in CI.
2. Runtime adapter port and the Herdr adapter (create, send with retry, state,
   resume with env, stop, notify).
3. `baton audit`: transcript matching for off-table commands and judgment events (R10, R13, R15).
4. Request lifecycle and `baton report` for R1–R16 from L1–L5.
5. Orchestrator loop: dispatch, notify-and-pull wait, the periodic check entry.
6. Gates and precedent lookup (minimal) and the Jev classifier port.
7. Day start / day end machines and orchestrator rollover with structured handoff.
8. Worker rollover and retire (with the retrospective hook point).
9. Pilot and acceptance of the collection path (§6 steps 3–4).
10. Cutover plan per DB and skills-repo coupling changes (after the freeze is lifted).

First thing to build: child 1 — every requirement in §1 is counted from the
action log it creates.
