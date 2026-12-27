# baton

A zero-base rebuild of the orchestration that runs coding-agent sessions (successor to the
`herdr-tab-orchestration` skill in the skills repository).

The idea: an agent does not decide what to do next. A deterministic script reads the current state
and prints the one next step; the agent carries it out and reports the result. Where a decision is
unavoidable, the script routes it to a fixed place (another deterministic rule, a fast yes/no
classifier, or a human gate) instead of leaving it to the agent.

The session runtime is pluggable: the core does not assume a particular terminal multiplexer. Herdr
is one runtime adapter among others.

Status: pilot. The design spec lives under `docs/design/`. The core, task store, action log,
`next`/`done`, dispatch, `tick`, `audit`, `report`, requests, gates, day start and day end, pause
and resume, worker rollover and the EPIC owner flow are implemented. Tagged releases (`pilot-N`,
built by `scripts/release.ts`) drive one real worker on baton's own tasks; the runbook is
`docs/design/pilot.md`.

## Build and test

Requires Deno (CI pins 2.9.7).

```
deno task check   # type check, lint, format check
deno task test    # unit, conformance and (optionally) beads-backed tests
```

The model replay conformance, `decide()` and log tests need neither `bd` nor `fslc`. The store and
flow tests need `bd` and a directory for throwaway databases: set `BATON_TEST_BEADS_ROOT` (and grant
write access to it); without them they skip with a message. They never touch the shell's
`BEADS_DIR`.

## Layout

- `src/core/` action kinds, `decide()`, the task transition function
- `src/store/` task store port and the beads implementation
- `src/log/` action log (L1), session record (L6)
- `src/cli/` the `baton` entry point (`next`, `done`, `task start|unblock`, `dispatch`,
  `worker rollover`, `session retire`, `tick`, `audit`, `report`)
- `src/session/` `baton worker rollover` and `baton session retire` (the retrospective hook point)
- `src/dispatch/` the pure dispatch decision, usage throttle, notify-and-pull, `baton dispatch`
- `src/request/` request lifecycle, store and RECEIVE; `src/telemetry/` L7 reader; `src/report/`
- `src/runtime/` runtime adapter port, the send protocol, resume spec; `herdr/` is the first adapter
- `spec/` formal models and replay-conformance fixtures; `test/`; `docs/design/` (the spec and the
  pilot runbook `pilot.md`)
- `scripts/release.ts` builds a git tag outside the repository and switches or rolls back the
  release in use (the pinned release of the pilot, spec §6 step 3)

Locations are explicit: `--beads-dir` / `BATON_BEADS_DIR` for the task store, `--state-dir` /
`BATON_HOME` (default `$HOME/.local/state/baton`) for logs.

## tick and audit

`baton tick` is script only (no LLM). For every worker session it works out what `next` would
return. It notifies a session only when that is actionable (not `WAIT`/`STOP`) and the session is
`idle`, once per pending decision, and records a `delivery` event in the action log. It records
stall origins (`stall` events, requirement R6) and then runs the audit from its cursor. It needs a
runtime adapter for `notify`/`state`; a build without one refuses to run `tick`.

`baton audit` audits every session of the L6 registry, the orchestrator included. A session that
registers itself (the orchestrator's `next`) records the id Claude Code gives its process
(`CLAUDE_CODE_SESSION_ID`, or `CLAUDE_SESSION_ID` when baton set one), which is how the audit finds
its transcript. Only the orchestrator's own `next` reads that variable (only there is the caller
known to be the orchestrator), and a later `next` of the same name with a different id (after
`/clear` or a restart) replaces the id of a self-registered record. A registered session whose
transcript is not found is listed as `missing`, never skipped.

Every `tick` also writes the L4 record: one `runtime` event per registered session (worker or
orchestrator), `{session, state, at}`, where `state` is the adapter state read (concurrently, each
read bounded) at the start of that tick. A session with no reading gets `state: "not_read"` and a
`reason` (its L6 state is retired/stopped/retiring, or it has no adapter handle), and a failed read
is `unknown` with a reason, so a missing reading is visible and never silent. The tick reads the
state of every session with a handle, also for a `WAIT` decision (it used to skip that read).

Every `next` writes the same record for its own session (a bounded 5 s read). A self-registered
orchestrator has no adapter handle: when the caller of `next` or `tick` is that session itself, the
pane named by `HERDR_PANE_ID` is read (not stored); any other record without a handle is `not_read`.
An `unknown` reason ends with why the read failed when the adapter gives it.

An installed release (`scripts/release.ts`) prints its `<root>/bin/baton` by absolute path in the
bootstrap prompt and every printed line, so a session does not need `baton` on PATH.

`baton audit` reads each session's Claude Code transcript from a cursor (`audit-cursor.json`) and
appends to `audit.jsonl` in the state dir: human turns (a user turn that is neither a harness
insertion nor matched by text hash to a delivery record) and state-changing commands that match no
issued action (R10a). The tool calls in the session's sub-agent files
(`<transcript without .jsonl>/subagents/`) count as the session's; what could not be read there
makes R10 `unknown`. It detects only; it blocks nothing. `src/report/metrics.ts` holds the pure
computations of R3, R6, R10, R13, R14 and R15; missing records give `unknown`, never a pass.

**Threat model.** The audit detects mistakes in ordinary agent work. It does not resist an agent
that deliberately evades it, and it must not be relied on as a security boundary.

## Requests, RECEIVE and report

A request (spec 3.2) is a beads task labeled `request`, created only by the `RECEIVE` action. Its
original acceptance criteria and due date are fixed metadata (`request_criteria`, `request_due`):
the store refuses any later write to them, also on `rejected -> planned`, and a request that
`RECEIVE` did not create reads as invalid and is never written. Its state is `request_state`, moved
only by `applyRequest` (`src/request/request.ts`, a 1:1 port of `spec/request.fsl`, checked against
`fslc conformance` vectors in `spec/results/request-conformance-d12.json.gz`; regenerate with
`deno task conformance:gen spec/request.fsl 12`).

After RECEIVE, `baton request plan <request> <task>... --session <name> --beads-dir <dir>` links the
tasks that carry the request out (`request_ref` on each task; a child under a linked task carries it
too) and moves it `received -> planned`; a task of another request, a request or gate, or a closed
task is refused before anything is written (baton does not check which session runs it; the
orchestrator does). `next` and `tick` then move the request by the tasks alone, counting the
children of a linked task too: `planned -> working` once a linked task is past `open` and not
closed, and `working -> awaiting_acceptance` once every linked task is closed. Each move is an L1
`exec` record (`request_planned`, `request_step`), and an action `next` issues for a task of a
request carries the request id in `request`.

`baton request accept|reject <request> --by <actor> --session <name> --beads-dir <dir>` decides a
request that awaits acceptance. A real request is decided only by a user actor (`--user-actor`, or
`userActors` of `dispatch-policy.json`); a request whose criteria start with
`TEST REQUEST, not
from the user:` may also be decided by `--by orchestrator --test`, recorded as
not the user's decision and left out of R1, R2 and R8. Every attempt, a refusal included, is an L1
`exec` record (`request_decided`).
`baton request withdraw <request> --by <actor> --session <name>
--beads-dir <dir>` lets the user
reject a request that was already accepted (same actors as accept): `accepted → rejected`, counted
as a rejection, the request task open again, the accept kept in L1. A rejected request is planned
again with `baton request plan` and the new work (`rejected -> planned`).

`baton next --as orchestrator --session <name>` issues `RECEIVE` for the first human turn (from
`audit.jsonl`) that no action references, once per turn, also while an `away` / `day_end` stop is
active (for the orchestrator `RECEIVE` precedes the stop, so the user's `return` can be received;
the worker order is unchanged). The agent classifies the turn and reports
`baton done <id> --result <token>`: `new_request --criteria <text> --due <RFC 3339 with zone>`
creates the request (inline, no file; `--file <json>` still works); `away` / `pause` / `day_end`
BEGIN the day machine (next section; its E1 step writes the lifecycle record, which holds several
independent stop reasons: `away` is refused while `day_end` is active) and `return` BEGINS the
return machine while the phase is `away` (S2-S6, then `running`; see Day start and return below; it
is refused while a shutdown is at E1-E4 or a day start runs, and in any other phase it keeps its
legacy effect of removing an `away` record that sits outside the machine); `answer:<gate>` /
`comment:<task>` only record a reference (`answer:<gate>` also closes the gate, see below); `other`
is recorded (`receive_other`) and settled by the next orchestrator `next` through the precedent
lookup, or an `ASK` (next section); `baton other-handled <turn> --session <name>` resolves a pending
`other` turn by hand. `pause` and `resume` are the pause and resume machine (see Pause and resume
below). A turn the orchestrator has already handled itself (a skill command that is none of these
tokens, a question answered in the chat) is reported as `other` and then marked with `other-handled`
before the next `baton next`, so no ASK is issued; the RECEIVE text says so. A repeated skill
command can also be settled by a rule: list the command in `handledCommands` of
`<state-dir>/dispatch-policy.json` (for example `["/herdr-tab-orchestration"]`) and `baton audit`
records `command` and `arg` on the `human_turn` of a turn that is exactly `<command> <word>` (the
word made of letters, digits, `_` and `-`; a turn with more text, or any other command, keeps only
its text hash and nothing else of it is stored). The precedent lookup then tries `{command, arg}`
first and `{text_hash}` second, and an ASK for such a turn carries the `{command, arg}` key, so the
rule its review writes covers the repeats. `due` must be RFC 3339 with an explicit zone. Every token
is recorded in L1 (`receive_class`).

## Gates, ASK and RULE_REVIEW

A decision the code cannot settle goes down the ladder of spec 3.5 (rule store, Jev, the LLM
judgment, a human gate; see "Scenes and the ladder" below). The orchestrator order is **RECEIVE >
stop > RULE_REVIEW > JUDGE > ASK > DISPATCH > WAIT**.

- **Precedent lookup.** For a pending `other` turn `next` looks the scene up in the rule store
  (`<state dir>/rules.json`; key = sha256 of the decision kind and scene, exact match only) and
  always logs a `precedent` event, hit or miss. A hit settles the turn (`receive_other_handled` exec
  with the rule id) and opens no gate. A miss issues `ASK`. A rule store that cannot be read gives
  `WAIT rule_store_unavailable`, never a miss.
- **ASK.** The agent writes `{decide, why, effects[2], recommend}` and reports
  `baton done <id> --result filled --file <gate.json>`. baton validates it against the gate
  template, then creates the gate: a beads task labeled `gate`, held by the user with `needs-reply`,
  with metadata `gate_template`, `gate_key`, `gate_options` (`A`, `B`), `gate_created_by`
  (`ASK:<action id>`), `gate_state`. One gate per ASK action id; a retry never creates a second.
  While a gate is open the orchestrator gets `WAIT gate:<id>`.
- **The answer.** The user answers in chat with a fixed token; the agent classifies the turn
  `baton done <id> --result answer:<gate> --answer <token>`. baton closes the gate with the token
  (`gate_closed` event, source `baton`) and records the reference. A token outside the gate's
  options leaves the gate open and the RECEIVE open: on an approval gate baton posts the accepted
  tokens on the gate once; on any other gate the reply is classified `comment:<gate>`.
- **RULE_REVIEW.** After every answer (and every gate closed outside baton) the next action is
  `RULE_REVIEW gate:<id>`; no new ASK starts while one is pending, RECEIVE and a lifecycle stop
  still issue. `baton done <id> --result rule --file <review.json>`
  (`{condition, scope, exceptions,
  outcome, reason}`) posts the review as one comment on the gate
  and writes the rule (`source: gate`; an active rule for the key is superseded explicitly);
  `--result no_rule
  [--file {reason}]` posts the review and writes no rule. Only a RULE_REVIEW
  result writes `rules.json` (atomic replace, under a lock; a malformed file is an error, never an
  empty store). The pending-review definition lives in `src/core/review.ts` and is the one the
  report uses.
- **Limit.** A gate closed outside baton (`bd close`) is noticed at the next `next` (or `tick`
  pass), which records `gate_closed` with source `external` and token `unknown`; nothing wakes an
  idle orchestrator for it.

## Scenes and the ladder

Any component may hand the ladder a decision by recording a **scene**: the L1 event
`{type: "scene", id, session, kind, scene, facts, answers, jev_map?, at}` through
`ActionLog.scene()` (idempotent per id; `recordScene()` in `src/request/scene.ts` adds the checks
that need the kind table). `kind` is a decision kind name (`src/rules/kinds.ts`; unknown =
Irreversible), `scene` the fixed flat fields that, with the kind, make the precedent key, `facts`
short snippets (capped, no local path or secret), `answers` the closed answer set (2 to 8 tokens;
`none_of_these`, `superseded`, `precedent_hit` and `question` are reserved; an approval kind is
answered exactly `approve`, `reject`). `jev_map: {yes, no}` names the answers a Jev yes / no stands
for. No producer other than the tick's screen labeling exists in this build.

- **A scene is unrouted** until a `scene_routed {scene, by: rule|jev|llm|gate, outcome?}` event, a
  done `WORK judge` with an answer of its set, or a done ASK exists for it. A judge closed
  `none_of_these` does not route it: it goes on to the gate.
- **`next --as orchestrator` routes** the session's unrouted scenes, oldest first, through
  `src/rules/ladder.ts`, which drives the verified model (`src/core/routing.ts`) step by step and
  asserts its invariants (a refused step fails closed to the gate): the rule store (a logged
  `precedent`, hit or miss; a hit decides, outcome inside the closed set only) -> an Approval kind:
  no allow list exists in this build, so the gate -> an Irreversible or unknown kind: the gate ->
  LowRisk with Jev on (`jev.json`) and a valid `jev_map`: yes / no decides (logged `jev` event, not
  reviewed), pass -> the judge -> Reversible, or Jev off: the judge. Scenes a rule or Jev settle
  need no action; the first that needs one yields it, so one `next` issues at most one action.
- **`jev.json`** (`<state dir>/jev.json`):
  `{enabled, profile: "personal"|"work", workApproved,
  kinds: {<kind>: {lower, upper}}}`. A
  missing or malformed file is OFF; `work` is OFF unless approved; only LowRisk kinds are ever asked
  (a test covers every kind of the table). The default adapter always answers `unavailable`.
- **WORK judge.** `WORK <scene id>` with detail `judge`: the facts and the closed answer set are
  printed, `refs: ["key:<sha256>"]` on the issued event (R10(b) reads it).
  `baton done <id> --result
  <answer>` re-checks the premise under the gate lock (scene unrouted,
  no review pending, the rule store again: a rule written meanwhile settles the scene and closes the
  judge as `precedent_hit`), records the intent (`scene judged <scene> <answer>`) first, then
  `scene_routed` by `llm`, then closes the action; a retry may only repeat the committed answer.
  `none_of_these` routes the scene to the gate (an ASK whose options A, B, ... stand for the scene's
  answers in order; the precedent lookup runs again first). An open judge never blocks RECEIVE or
  the stop and is never checked against the task store; the rule store is consulted again before it
  is re-offered.
- **RULE_REVIEW of a judgment.** After a judgment the next action is `RULE_REVIEW judge:<WORK id>`;
  its `rule` result writes the rule store with source `llm_judgment` and the scene's kind and key
  (the outcome must be one of the scene's answers; the review text is kept in L1, there is no task
  to post it on). The same flow as the gate review handles both.
- **Notify.** The tick wakes an idle orchestrator for a pending judge read-only (a prediction: no
  routing, lookup or Jev call is written); the R14 snapshot lists the unrouted scenes and the due
  judge. A rule store that cannot be read gives `WAIT rule_store_unavailable`.
- **Not in this build:** a real Jev adapter (the port is an interface; the adapter belongs to the
  skills repo), an approval allow list, any scene producer besides screen labeling, and a Jev
  accuracy sample (spec 3.5: an independent evaluator).

## Report

`baton report --state-dir <dir> [--beads-dir <dir>] [--telemetry <file>] [--supplied <json>]
[--l3-events <json> | --user-actor <name> ...] [--since <RFC 3339>] [--container-epic <id> ...]
[--beads-events <file>] [--unrecorded-support <epic>=<n> ...]`
prints R1-R16 as `{id, requirement, value, evidence}` (JSON, then a short table). It is not a judge:
it prints values and evidence, the evaluator decides. Anything unobserved or not supplied is
`unknown` (never a pass). R2, R3 and R15 need the user-authored L3 events themselves (`--l3-events`:
a JSON array of `{id, at, kind, task, request?}` from the evaluator or a `bd` export); a boolean
claim (`l3UserEventsObserved` in `--supplied`) is rejected. With `--beads-dir` and
`--user-actor <name>` (repeatable) instead of a file, the report reads them itself from the beads
events journal (`bd events export`): every journal row whose actor is one of the named user actors
becomes `{id: journal-<seq>, at, kind: <op>, task}` (no request link); a `create` is not an
intervention and is skipped. The events are not observed (a warning, R2, R3 and R15 stay unknown)
when the journal cannot be read, when none of the named actors appears in it (a mistyped name, or
rows trimmed by retention) and when a row of a named actor is unreadable; naming both `--l3-events`
and `--user-actor`, or an empty name, is a usage error. The journal is per replica and bounded by
bd's retention (7 days or 100k rows by default), so an older user event is gone from it. R15 counts
an event as seen only when the action issued next for its task lists its id in `refs`, so
`baton next` writes those ids itself: when the user's actors are named (`--user-actor <name>`,
repeatable, or `userActors` in `<state-dir>/dispatch-policy.json`) and `--beads-dir` is set, each
action issued for a task lists the user's journal events on that task (up to now) that no earlier
action lists. This costs one `bd events export` per issued action with a task; with no actor named
nothing is read and no id is written, and a journal that cannot be read is a warning (the action is
still issued, with no such refs, and R15 then says the events are unreferenced). `--user-actor` on
`next` without `--beads-dir`, an empty name or one with surrounding spaces is a usage error. R15
checks such an event on the first action issued for its task after it (what `next` lists it on), not
on the owner's next action of any task. `report` uses the same `userActors` of the policy file when
neither `--l3-events` nor `--user-actor` is given and `--beads-dir` is set. The journal has no
request link, so only the task match is written. `--since <RFC 3339 with a zone>` is the start of
the observation, named by the evaluator (no default; without it every input counts): human turns and
user L3 events strictly before it, also those that match a request started earlier, are not charged
to R3 and not pending for R15, nor is an unresolved `other` turn among them (an input at the very
instant counts; the turn that starts a request stays), and R2, R3 and R15 list them under
`outsideObservation` so nothing is hidden (the user's closes of the pilot's own approval gates, made
before the observation starts, are such events). A user event at or after `since` on a task that
belongs to no request stays unmatched and goes to the evaluator: the journal has no request link,
and no matching rule is added for it. Waiting_human entries are request state with no time and are
never windowed. Coverage and every other row still read the whole record. `--manual-session <id>`
(repeatable, named by the evaluator, no default) names sessions driven by hand, such as the pilot
orchestrator before cutover: their off-table and unclassified commands are not counted in R10 (a)
and are listed by name and count under `outsideAutomation` (the audit still reads them, so coverage
is unchanged, and R10 (b) is unchanged); after cutover the flag is no longer passed.
`--gate-wait <gate-id>,<start>[,<end>]` (repeatable, named by the evaluator, no default; no `end` =
the gate is still open) takes a wait for a human gate out of the R6 stalls and lists it by gate id
and time taken out under `excludedHumanGateWaits`; a wait for a usage hold is never named and stays
counted. R11 (3) allows at most 3 orchestrator support actions per EPIC over the EPIC's whole life
(`--since` does not window it): dispatches, changes of worker, tasks created for the worker and
comments to the holder; PLAN and baton's notifies are listed, not counted (spec, implementation
notes). A task counts against the topmost EPIC above it that a worker ever held. `--beads-events`
takes the NDJSON of `bd events export`; without a complete one R11 (3) is `unknown`.
`--unrecorded-support <epic>=<n>` declares support the records miss. Only the evaluator passes it,
with the transcript evidence, never the orchestrator grading itself; without it a held EPIC below
the limit stays `unknown`. `--container-epic <id>` (repeatable) names an EPIC that is only a bin for
tasks: it is left out, and listed with its count, only if no worker ever held it (goal sk-w6pc is
about an EPIC given to a worker; spec, implementation notes). Invalid `--supplied` values, request
tasks that were not read, a store that disagrees with the L1 `RECEIVE new_request` events, and
partial telemetry all give `unknown`. R12 is `n/a` only while `<state-dir>/policy.json` says
`{"orchestrator_midday_rollover":"prohibited"}` (absent file: `unknown`). `--telemetry` reads the
file a local OpenTelemetry collector wrote (L7; example configuration in
`src/telemetry/otelcol.example.yaml`; no collector is started by baton). R4 reads the `precedent`
and `exec gate open` events: a gate opened while its lookup had a hit, or while an active rule for
its key already existed, fails; a gate with no logged lookup, or an unreadable rule store, is
`unknown`. R5 reads `gate_closed` and the answer references: each needs a RULE_REVIEW done with
`rule` or `no_rule` (a review not yet done is `unknown`, a skipped one is `fail`). The report takes
the rule list as `ReportInput.rules`; `baton report` reads `<state dir>/rules.json` and passes it (a
missing file is an empty store). Only a rule file that cannot be read or is malformed makes R4 with
a gate (and R10(b) with a judgment) `unknown`.

## Day end and away (child 7, PR A)

`src/core/lifecycle.ts` is the verified port of `spec/lifecycle.fsl`; `src/day/` drives it. The
day-machine record is `day.json` in the state dir (phase, mode, the record instance id, the E3
deadline, per-worker notified flags, the handoff cursor); a missing file is `running`, so flows that
never start the machine are unchanged, and a file that cannot be read makes the orchestrator's
`next` a `WAIT day_state_unreadable` (never `running`). Every step projects `day.json` plus the real
facts (L6, the adapter state, L1) onto the port (`src/day/projection.ts` explains the projection)
and takes the effect only when `applyLifecycle` allows the transition; a refusal writes nothing.

RECEIVE `away` / `day_end` begin the machine (`away` only from `running`, `day_end` from `running`
or `away`; a begin the machine refuses is printed, recorded as a failed `lifecycle` exec and still
closes the RECEIVE). Then the orchestrator is given one step at a time as a `RUN` of
`baton day e<n> --record <id>` (all `baton day ...` lines are self-matched by the audit):

| Step | What it does                                                                                                                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| E1   | writes the record of kind `<k>` with a fresh instance id (`lifecycle.json` gains `record`); it replaces `day_end` / `away` only, a `quota` entry is kept                                                                                                                       |
| E2   | notifies each worker that is `idle` now, once per record instance (not a worker that already got `STOP <k>` under it, not a working, stopped, retired or retiring one)                                                                                                         |
| E3   | driven by `baton tick`: an `absent` worker is marked `stopped` in L6; an `idle` worker whose last action is `STOP <k>` is stopped through the adapter, then marked; all stopped -> E5 (away: `away`); 30 minutes after E2 -> E4 (the clock is injected)                        |
| E4   | REPORT the workers not confirmed absent; their L6 state stays, they go into the handoff                                                                                                                                                                                        |
| E5   | appends the usage reading (unknown stays unknown) to `usage-samples.jsonl`                                                                                                                                                                                                     |
| E6   | writes `handoff.json` (`{version, items:[{id, kind, ref, next_action, consumed}]}`) for ALL open items; the item kinds are a closed table (`src/day/handoff.ts`), E6 fails closed on an open thing of a kind with no consuming action                                          |
| E7   | disables the trigger and the collector: `trigger.json` / `collector.json`, plus an optional hook per switch from `hooks.json` (`{"trigger_disable": [argv], "collector_stop": [argv]}`); `not_configured` is recorded explicitly; `tick` does nothing while the trigger is off |
| E8   | REPORT day end -> `off` (the session that ran it gets `STOP day_end`; a new session starts the day, see PR B)                                                                                                                                                                  |

Away runs E1-E4 and stays in the `away` phase (the trigger stays enabled). Each step re-checks its
premise when it runs, writes its intent (an L1 `exec`) before the effect and completes only what is
missing on a retry (never a second stop, notify or REPORT); a step that fails after its retry
records a REPORT (an L1 `exec` `REPORT day_step_failed ...`, once) and the machine stays at it. E3
is the only step the orchestrator does not RUN: it gets `WAIT day:e3` and `tick` wakes it when the
machine moves. Order: RECEIVE > day step > stop > RULE_REVIEW > JUDGE > ASK > DISPATCH > WAIT, so
under its own `day_end` record the orchestrator still gets E2-E8. `tick` also wakes an idle
orchestrator for a pending step (the machine state is in the input snapshot). STOP actions carry
`input.record`.

## Day start, return, the handoff and the rollover flag (child 7, PR B)

**Entry points** (no new RECEIVE token). The day start begins when the first writing
`baton next --as orchestrator --session <name>` of a NEW session finds the phase `off` (the model's
`start`): a session that has already acted since the last shutdown began (the one that ran the day
end gets `STOP day_end`) never starts a day, so use a fresh session name each day; two concurrent
first `next` calls begin one S1. The begin registers the session in L6 (role `orchestrator`, state
`working`, `env.CLAUDE_SESSION_ID` when the process env has it; idempotent, an existing record keeps
its handle, runtime and env). baton starts no process: a self-registered session has no adapter
handle and is never notified. Every `next --as orchestrator` makes the same record when the session
has none (also without a day machine, as in the pilot), so the orchestrator is a registered session
of the audit; the L6 `state` is the lifecycle step baton last wrote, and the adapter state at each
`next` and `tick` is L4. RECEIVE `return` while the phase is `away` begins the return (S2-S6, then
`running`; S1 and S7-S10 are skipped and the handoff is not read); `away` is allowed again once it
finished. A fresh state dir with no `day.json` stays `running`.

Each step is `baton day s<n> --record <id>` (`--worker <id>` for S6, `--item <id>` for S8, in the
printed line), a `RUN` of the orchestrator, under the same discipline as E1-E8 (the port decides,
intent first, a retry completes only what is missing, a conflicting retry is refused naming the
committed one, one gate lock, a failing step REPORTs and the machine stays: `tick` retries it, also
while the trigger is off, and wakes the idle orchestrator).

| Step | What it does                                                                                                                                                                                                                                                                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1   | reads the predecessor's `handoff.json`: ok -> S2; missing -> S2 with a REPORT; unreadable or corrupt is NOT missing: REPORT, the machine stays                                                                                                                                                                                                                                        |
| S2   | releases the `day_end` / `away` record (completed or not; `quota` is kept) and resets the per-worker S6 counters                                                                                                                                                                                                                                                                      |
| S3   | the audit catch-up through the same code path as `baton audit`; its summary is one L1 exec                                                                                                                                                                                                                                                                                            |
| S4   | the read-only listing of deferred tasks whose wake time passed and tasks (and requests) past their due, one L1 exec; an unreadable store REPORTs and stays (`src/day/timed.ts`, through `bd`)                                                                                                                                                                                         |
| S5   | the usage reading appended to `usage-samples.jsonl`; over the limit records `throttling in force` (the dispatch throttle reads `usage.json` every time); unknown stays unknown                                                                                                                                                                                                        |
| S6   | one worker per action: a worker whose L6 state is `stopped` and whose adapter reads `absent` right before is resumed (`runtime.resume`); an active worker the adapter reads `absent` is marked stopped (a resumed one that is absent again counts as a failed attempt) and resumed; three failed attempts REPORT and go on; a worker whose L6 state is not `stopped` is never resumed |
| S7   | if `rpend`: the PREDECESSOR orchestrator L6 records are marked `retired` (the successor is the current session; baton creates no process) and `rpend` is cleared; else skipped                                                                                                                                                                                                        |
| S8   | consumes each handoff item, one action per item; S9 is not reachable until all are consumed                                                                                                                                                                                                                                                                                           |
| S9   | enables the trigger and the collector (`trigger.json`, `collector.json`; optional `hooks.json` `{"trigger_enable": [argv], "collector_start": [argv]}`; `not_configured` is recorded explicitly; a failing hook REPORTs and the machine stays at S9)                                                                                                                                  |
| S10  | REPORT day start -> `running`                                                                                                                                                                                                                                                                                                                                                         |

**Handoff consumption.** Every kind of the closed table has one fixed effect: the subject is
re-verified against the live system; still open -> recorded as taken over by the day-start
orchestrator and left to the ordinary flow (an open gate stays `WAIT gate:<id>`, a pending review is
issued by the ordinary order); no longer open -> recorded resolved; both mark the item consumed once
(`consumed`, `outcome`, `consumed_at` in `handoff.json`; the verdict is committed in L1 first and
honoured on a retry). An item of a kind with no consumer (a file written by another version) fails
S8 closed. S8 changes nothing of the subject.

**Rollover flag.** `policy.json` `orchestrator_midday_rollover` is `prohibited` or `allowed`; a
missing or malformed file or any other value is `prohibited` for decisions (`baton report` keeps
`unknown`). The threshold is an input: `rollover-evidence.json`
`{"threshold_reached": true|false, "observed_at": "<ISO>"}` or
`{"context_fraction": 0..1, "observed_at": "<ISO>"}` (reached at 0.8 or more), written by whatever
observes the harness; missing, malformed or older than 15 minutes is unknown (and so is a reading
from before the last day start or rollover: it observed the previous session) and never sets `rpend`
or rolls over. When it is reached (the writing `next`, phase `running`, no stop): `prohibited` sets
`rpend` once and the orchestrator keeps issuing work (S7 starts the successor at the next day
start); `allowed` issues a `ROLLOVER` whose line `baton day rollover --record <id>` retires the
session's L6 record and returns to `running` (R12 spacing and limits do not apply, O2).

## Pause and resume (bt-yjg)

A pause stops everything without a day boundary (a network loss on the move, an OS restart): no
handoff, usage record, day end report or orchestrator rollover. RECEIVE `pause` begins the machine
like `away` (only from `running`): E1 writes the `away` record, so the workers get `STOP away`,
E2-E4 are the away steps, and where E3 / E4 would end in `away` the pause runs E7 (the trigger and
the collector are disabled; the `hooks.json` hooks `trigger_disable` / `collector_stop` run, which
is where a cron or a patrol outside baton is stopped) and ends in the phase `Paused`. E5, E6 and E8
are refused. E7 leaves one short checkpoint, `REPORT pause <record>`.

RECEIVE `resume` is accepted in `Paused` only. On the day the pause began it begins the resume: S2
releases the record, S3-S6 are the return's steps, S9 enables the trigger and the collector
(`trigger_enable` / `collector_start` hooks, which is where the cron and the patrol are created
again), S10 reports (`REPORT resume_done`), then `running`; S1, S7 and S8 are skipped. On another
day (the LOCAL calendar date of the machine's `TZ`, the pause's `begun_at` against the RECEIVE) a
resume is a day start, and a day start is begun by a NEW orchestrator session, so RECEIVE `resume`
is refused (naming that) and the first writing `next` of a new orchestrator session begins it:
`Paused -> S1` and the whole S1-S10 runs. On the day of the pause a new session does not start the
day. While `Paused`, `return`, `away`, `pause` and `day_end` are refused (a resume first), and the
orchestrator is not woken: after an OS restart the entry is the orchestrator's own session
restoration, then the user's `resume`.

## Worker rollover, RETIRE and the retrospective hook

A worker's `next` order is stop, a CAN action, then the rollover predicate: context near ->
`ROLLOVER` reason 2; nothing held (no open task) -> `ROLLOVER` reason 1; otherwise `WAIT`. The
context evidence is an input, `<state dir>/context/<session id>.json`
(`{"threshold_reached": true|false,
"observed_at": "<ISO>"}` or
`{"context_fraction": 0..1, "observed_at": "<ISO>"}`, near at 0.8 or more), written by whatever
observes the harness; missing, malformed, older than 15 minutes or future-dated is unknown and never
gives reason 2. The printed line is `baton worker rollover
--session <s> --reason <1|2>`: it
re-checks the premise and writes L6 `rollover_requested` once (rerunning it is a no-op; another
reason is refused). Such a worker is not woken or dispatched to. The orchestrator then gets `RETIRE`
with `baton session retire <id>` (before any review, ASK or DISPATCH): L6 `retiring`, the
retrospective hook, the adapter stop, L6 `retired`; a rerun continues where it stopped. The hook is
`policy.json` `retrospective_hook`, the absolute path of an executable run as `<path> <session id>`
(no shell, 120 s); absent is recorded as "not configured", a failing hook is recorded and does not
block the retire. baton never runs `/retrospective` itself.

`baton session retire <id>` also closes the record of an orchestrator that ended without a day end
(run by hand, no hook and no stop): the current orchestrator adopts its work, L6 becomes `retired`
and its open stall is closed `cleared`. It refuses unless another live orchestrator has been issued
an action since the last one of `<id>` (an `<id>` that was never issued one is refused too), and
while a day transition that `<id>` began is still in progress. R15 reads the adopter's actions, from
the adoption on, as the owner's. The time the stall already lasted stays in R6.

## EPIC owner: PLAN and CLOSE_EPIC (child 8, PR B)

A worker whose own tasks include an `epic`-type task is that epic's owner.

- `PLAN <epic>` is issued when the started epic has no children. The agent writes a JSON file
  (`{"children": [{"title", "description", "depends_on": [<earlier index>], "labels": [..]}]}`, 1-20
  children, no other keys) and reports it with
  `baton done <id> --result filled --file <state dir>/plan-<id>.json`. baton lists every problem in
  an invalid file and keeps the action open; a valid one is written to the task store. The intent
  (the plan hash) is recorded first, each child carries a `baton_plan` metadata mark, so a rerun of
  the same file creates only the missing children, and a different plan for the same action is
  refused naming the recorded hash.
- `CLOSE_EPIC <epic>` is issued only when every child is closed and every child PR (the child's
  `external_ref`, a GitHub PR URL) is merged. The line is `baton epic close <epic> --session <s>`;
  it re-verifies under the gate lock, closes through the task model, records an exec, and is
  idempotent. PR state is read through `gh pr view` (the PR port); an unreadable state never closes
  an epic. While a PR is open or unread the owner just waits.
- An epic is never closed as WORK: `done --result done` on an epic is refused.
- A WORK on a `user-feedback` task is closed with
  `done <id> --result done --recheck "<what to
  watch>"`; without `--recheck` the close is refused
  and the refusal names the option. The text is recorded in the action log's exec record.

## Dispatch, notify and throttle

The orchestrator order is RECEIVE, then the day-machine step, then a lifecycle stop, then
`RULE_REVIEW`, then `ASK`, then `DISPATCH`, then `WAIT`. `src/dispatch/decide.ts` (pure) issues at
most one `DISPATCH` per `next`: the eligible task with the highest priority (the smallest number, P0
first), and among equal priorities the first by id; a task whose priority cannot be read counts as
P2, the beads default. A task held back by the EPIC limit or by throttling is skipped for the next
one in that order. Eligible means an unassigned open task that is not a gate, a request, labeled
`needs-reply`, blocked, or a child of an EPIC a worker holds or that its owner parked (assignee
cleared, `wake_to` set). The target is an idle worker with no active task, else a new `w-<n>`
session (up to 2 live workers by default) with a model from a label table (`model:opus` and so on,
default `sonnet`). Context size is never an input. Optional overrides are read from
`dispatch-policy.json` in the state dir (`maxWorkers`, `epicLimit`, `defaultModel`, `modelByLabel`,
`cwd`, `epicWindowHours`, `fiveHourLimit`, `scopeLabel`, `containerEpics`). The pilot scope
`scopeLabel` (spec §6 step 3) limits baton to the tasks that carry that label: any other task is out
of range (`out of scope (no label <x>)`) for `next`, `baton dispatch`, tick and notify alike, and
the R14 snapshot lists only the tasks in range. It is unset by default (every task is in range); a
value that is not a plain label (letters, digits, `.`, `_`, `:`, `-`, at most 64), or a policy file
that exists but cannot be read or parsed, puts every task out of range rather than none.

The printed line is `baton dispatch <task> --to <session> [--create --model <m> --cwd <dir>]`. It
checks that the task is still in the queue (otherwise exit 1, nothing written), then creates the
session through the injected runtime (`CliContext.makeRuntime`; the default is built only in
`src/cli/runtime_default.ts`), writes `handoff` through the store with the guarded `bd update`,
records L6 and an L1 `dispatch` exec, and notifies the worker. If the handoff fails after a create,
the new session stays registered and idle. Running it again for a task already handed to that
session is a no-op. In both modes the target must be a registered worker that is idle with no active
task (`--create` on a name L6 does not know creates it); `user`, `orchestrator` and any non-worker
name are refused, and task and session ids may contain only letters, digits, `.`, `_` and `-`. The
worker learns its session name and dirs only from the bootstrap prompt, so the create result is
honoured: if that prompt is not delivered (`busy_timeout`, `dialog`, `gone`) the command prints the
failure, exits 1, leaves the task unassigned and keeps the session registered as `planned`; the next
decision prints the `--create` line for it again, which re-delivers the prompt once the session is
idle. An EPIC takes no further dispatch once 3 dispatches are recorded for it over its whole life
(R11(3), `epicLimit`; a PLAN is not counted; dispatches under a child EPIC count against the topmost
EPIC a worker ever held); past that, `next` returns `WAIT epic_dispatch_limit`, names each such EPIC
with its count, and prints no reset time: nothing frees it, the orchestrator judges it. An EPIC
listed in `containerEpics` (an array of ids: a bin for tasks that no worker holds) is limited within
a sliding window instead (`epicWindowHours`, 24 h), and `next` then prints when the oldest counted
dispatch leaves the window. `next` never dispatches a listed EPIC itself. A listed EPIC that a
worker ever held, a `baton dispatch` of a listed EPIC itself by hand, and a `containerEpics` that is
not an array of valid ids all get the lifetime limit.

A worker writes to beads under its session name, not the git user's: `--create` sets
`BEADS_ACTOR=<session>` in the new tab's env (kept in L6 for `resume`), and every `WORK` print tells
the worker to give `--actor <session>` on each writing `bd` command, so a worker created without the
variable does the same. No hook is involved.

Notify and pull: a write that changes another session's input (a dispatch, a worker's `done` close
or block, a task unblock) notifies the owner session once, best-effort, with the fixed prompt
`run baton next` and no content; the session pulls with `baton next`. A notify is sent only when the
owner's decision is actionable and the session is `idle`; otherwise it is logged and left for
`baton tick`, which now also notifies a registered orchestrator whose decision is a `DISPATCH`. An
orchestrator whose `DISPATCH` stays unstarted is re-notified with the tick's bounded retry (10
minutes, at most 3 repeats). Stopped and retired sessions are skipped, and one owner failing does
not skip the others. There is no resident watcher.

Throttling reads `usage.json` in the state dir (`week_share`, `five_hour_share` in 0..1,
`observed_at` as an ISO time). At week share 0.90 or more (R7), or five-hour share 0.95 or more (a
baton setting, not a spec number; policy `fiveHourLimit`), new dispatch of tasks that do not come
from a direct user request (label `request` on the task or an ancestor) is withheld: `next` returns
`WAIT usage_throttled`. A user request is never throttled. A missing, invalid or stale (over 15
minutes) reading is `unknown`: it never throttles, and `next` prints `usage: unknown (...)`.

Every `next` and every `tick` also appends one L5 record (`type: "usage"`) to `actions.jsonl`: the
figures it read, or `known: false` with the reason (no `usage.json`, stale, invalid). A missing
source is therefore a visible record, not a silence. `baton report` R7 takes the weekly share from
the evaluator's supplied figure when there is one, else from the highest week share any sample saw;
its evidence (`l5`) shows the sample count, how many were known or unknown and why, and the latest
sample. Samples exist only while `usage.json` is written by something (the evaluator or a later
collector); without one every sample is `unknown` and R7's weekly part stays `unknown`.

`baton usage collect --file <reading>` is that collector: it writes `usage.json` from the `--json`
output of the skill's `usage_gate.ts` (the session window is the five-hour share; the
`week (all models)` window, or the highest per-model week when there is none, is the week share;
percentages become shares in 0..1; `observed_at` is now). It is run by whatever already reads the
usage on a schedule, e.g. `usage_gate.ts --json > reading.json` then
`baton usage collect --file reading.json` (`--file /dev/stdin` also works). A reading that lacks
either window or has a figure out of range writes nothing and exits 1, so the old `usage.json` goes
stale and reads `unknown`, never a guessed number. Run it at least every 15 minutes: a reading older
than that is `unknown`.

## Runtime port

`src/runtime/port.ts` is the only thing the core knows about a runtime: `create`, `send`, `state`,
`resume`, `stop`, `notify`, with closed result sets (`delivered | busy_timeout |
dialog | gone`) and
states (`absent | starting | idle | working | dialog | exited | unknown`). Nothing under `src/core`,
`src/store`, `src/log` or `src/cli` imports a concrete adapter, except the composition root
`src/cli/runtime_default.ts`.

- `send.ts`: the send protocol shared by all adapters. It delivers only when `state` reads `idle`
  twice in a row, backs off (2 s, 5 s, 15 s) while the session is busy or `unknown`, and never sends
  into a `dialog`. The sleep is injected, so tests do not wait.
- `resume.ts`: rebuilds the start spec from the L6 record (cwd, env, model, agent definition). The
  new session gets the record's env plus `PATH` and `HOME` from the current process and nothing
  else; errors name env keys, never values.
- `herdr/`: the Herdr adapter over the `herdr` CLI through an injectable command runner. Its tests
  run against recorded outputs in `src/runtime/herdr/testdata/`. The handle is a pane id. The L6
  record also keeps how the session was created: an agent session whose agent has exited reads
  `exited` (text is never typed into its shell); `stop` closes only a handle recorded as created by
  the adapter.

Japanese: [README-ja.md](README-ja.md)
