# baton formal models (FSL)

Japanese: [README-ja.md](README-ja.md). The models encode the state machines of
[docs/design/spec.md](../docs/design/spec.md) (sections 1, 3.1, 3.2, 3.3, 3.5
and Appendix A). Per section 4, a design change is a change to these models plus
their verification results; the prose follows the models.

## Pinned checker

`fslc 4.12.0` (verifier fslc-rust 4.12.0, solver Z3 4.16.0.0). Check with
`fslc version`. Upgrade only by an explicit task.

## Files

| File | Models | Spec |
|---|---|---|
| `task.fsl` | task status / assignee transitions: port of the current `status_rules.fsl` (actions and I1-I10 unchanged) plus authority, edge and progress properties | 3.2 Task |
| `lifecycle.fsl` | orchestrator day start / day end / away / return with 2 worker sessions: lifecycle records, worker `decide()` (step 0 and the rollover predicate), tick / notify, adapter stop / resume, the orchestrator rollover flag, handoff, L7 collector | 1 (R6, R11(1), R13, R14), 3.1, 3.2, Appendix A |
| `request.fsl` | request lifecycle (states only) | 1 (R1-R3), 3.2 Request |
| `routing.fsl` | the decision ladder: rule store, allow list / precondition, Jev, LLM judgment, human gate, RULE_REVIEW | 1 (R4, R5, R10b), 3.1 decision rule store, 3.5 |
| `results/*.txt` | raw command output; line 1 is the exact command, run from the repo root | |
| `results/variants/` | derived models used by single runs (liveness from other start states, the task mutation copy) | |
| `results/mutation/` | lifecycle mutation: the variants, the mutant generator and driver, the merged result | |

## How to run (from the repo root)

Properties whose name starts with `X_` are expected to fail: each records a
spec or reference defect with its counterexample (see "Defects found"). The
main runs exclude them by name.

```
fslc check spec/task.fsl
fslc verify spec/task.fsl --depth 10 --vacuity error \
  --exclude-property X_A3_worker_scope --exclude-property X_A6_feedback_recheck_any
fslc verify spec/task.fsl --engine induction --depth 10 --vacuity error \
  --exclude-property X_A3_worker_scope --exclude-property X_A6_feedback_recheck_any
fslc verify spec/task.fsl --depth 10 --property X_A3_worker_scope          # expected: violated
fslc verify spec/task.fsl --depth 10 --property X_A6_feedback_recheck_any  # expected: violated

fslc check spec/request.fsl
fslc verify spec/request.fsl --depth 16 --vacuity error
fslc verify spec/request.fsl --engine induction --depth 16 --vacuity error

fslc check spec/routing.fsl
fslc verify spec/routing.fsl --depth 12 --vacuity error
fslc verify spec/routing.fsl --engine induction --depth 12 --vacuity error

fslc check spec/lifecycle.fsl
# safety, unbounded (all invariants and trans properties); the exact
# --exclude-property list (every leadsTo, reachable and X_ property) is on
# line 1 of results/lifecycle-verify-induction.txt
fslc verify spec/lifecycle.fsl --engine induction --depth 3 --exclude-property ...
# reachability witnesses and safety to depth 32 (several minutes)
fslc verify spec/lifecycle.fsl --depth 32 --exclude-property ...   # see results/lifecycle-verify-depth32.txt
# liveness (bounded; see "Liveness")
fslc verify spec/lifecycle.fsl --depth 12 --exclude-property ...   # see results/lifecycle-live-running-d12.txt
fslc verify spec/results/variants/lc-e3w-w2-live.fsl --depth 10 ...
fslc verify spec/results/variants/lc-off-w1-live.fsl --depth 14 ...
fslc verify spec/results/variants/lc-away-w1-live.fsl --depth 12 ...
fslc verify spec/lifecycle.fsl --depth 8 --property X_r14_no_repeat_stop   # expected: violated
fslc verify spec/lifecycle.fsl --depth 8 --property X_r14_any_wake         # expected: violated

fslc mutate spec/results/variants/task-mut.fsl --depth 10 --max-mutants 5000
fslc mutate spec/request.fsl --depth 14 --max-mutants 5000
fslc mutate spec/routing.fsl --depth 10 --max-mutants 5000
```

`results/task-mutate.txt` was produced from an identical copy of
`results/variants/task-mut.fsl` in an untracked scratch directory; its line 1
shows that path.

Lifecycle mutation uses its own catalog (see "Mutation"); the scripts in
`results/mutation/` regenerate and judge it.

The lifecycle runs use `--vacuity warn` (the default): with two workers the
checker's vacuity probe exhausts its state budget and reports
`vacuity_probe_truncated`, not a verdict. Non-vacuity of the lifecycle
properties is shown by the reachability witnesses instead. The other three
models run with `--vacuity error`.

## Properties, spec sections and results

Result key: **proved** = unbounded induction proof (invariant / trans, or
ranked leadsTo); **bounded N** = no violation up to depth N (BMC, lasso-shaped
runs for leadsTo); **witnessed @N** = reachable at step N; **violated** =
counterexample recorded (expected, `X_` properties only). Raw files:
`results/<model>-*.txt`.

### task.fsl

| Property | Spec / source | Result |
|---|---|---|
| I1-I4, I6-I10 (I5 unused) | 3.2 Task (invariants of the reference) | proved; bounded 10 |
| AUX_wake_to_agent (helper) | none | proved |
| A1 only the orchestrator dispatches (new holder as hooked) | 3.3 DISPATCH, R11(3); reference | proved |
| A2 in_progress is entered only by the agent that becomes holder, on its own or an unassigned task | reference (start) | proved |
| A3 a worker never takes or reassigns another live worker's task | C (EPIC owner end to end); reference | proved |
| A4 the user's open task leaves the user only by the orchestrator | reference (release never on the user's task) | proved |
| A5 closing only by the user, the holder or the orchestrator; the orchestrator never closes a live worker's started task | reference (close) | proved |
| A6 a user-feedback task closed by an agent carries a recheck (started work) | R15; reference | proved |
| A7 the user only closes or reopens | reference | proved |
| A8 a blocker is added only by the holder or the orchestrator | 3.3 event table; reference | proved |
| A9 deferred only by an agent; the user's task only by the orchestrator with a date | reference, I8 | proved |
| A10 events outside the wrapper change no holder (except giving an open task to the user) and change status only by a dated wake | 3.1 "all writes go through baton" | proved |
| A11 needs-reply is set only when a task is given to the user | reference | proved |
| A12 ask-user closes the work task, which was hooked / in progress and held by the asker | reference (ask_user) | proved |
| A13 a started task of a live worker leaves it only by its own release, a verified-gone holder, or a dated park that remembers it | C; reference | proved |
| E1 a closed task only reopens (open, unassigned, not started) | reference | proved |
| E2 deferred is entered only from open / hooked / in_progress | reference | proved |
| E3 started is set only by the holder starting | reference | proved |
| E4 a new agent holder starts fresh | reference | proved |
| E5 taking back an in-progress task changes the holder | reference (takeback) | proved |
| E6 a new worker holder gets the task hooked or in progress | reference | proved |
| E7 in_progress <=> started; hooked => not started | reference | proved |
| L_snooze_returns: a dated defer returns by itself | I8's reason | proved (ranked, helpful `wake`) |
| L_unblock_window: the blocked window ends | R6 for the owner; 3.3 | bounded 10 |
| R_* (13 witnesses: confirm asked, unblock window, user blocked / snoozed, takeback of a gone holder, each authority actually usable, ...) | 3.2 | witnessed @1-3 |
| X_A3_worker_scope | reference rule (comment of `block`) | violated @2 (finding T1) |
| X_A6_feedback_recheck_any | reference rule, R15 | violated @2 (finding T2) |
| X_agent_task_deferred, X_agent_task_dated (witnesses) | 3.2 "deferred only for a human-held wait" | witnessed @2 (defect D3) |

### request.fsl

| Property | Spec | Result |
|---|---|---|
| Q_edges: only the edges of 3.2; created only by RECEIVE | 3.2 Request | proved; bounded 16 |
| Q_accepted_final | 3.2 | proved |
| Q_fixed_fields: criteria and due never change after RECEIVE (incl. rejected -> planned) | 1 (unit of a request), 3.2 | proved |
| Q_wh_entry_counted, Q_wh_only_on_entry, Q_wh_counted: every entry into waiting_human is counted, nothing else | R3, 3.2 | proved |
| Q_rejection_counted, Q_rejection_only_on_reject, Q_rejected_counted | R1 | proved |
| Q_receive_not_intervention, Q_no_counts_before_receive | R3 | proved |
| Q_created_by_receive | 1, 3.2 | proved |
| L_received_planned, L_planned_working, L_rejected_replanned | R6 | proved (ranked) |
| R_accepted_first_time (R1/R2 case), R_rejected, R_reject_then_replan, R_waiting_then_working, R_reject_replan_accept, R_counts_saturate | 3.2 | witnessed @5-13 |

### routing.fsl

| Property | Spec | Result |
|---|---|---|
| D_approval_no_jev_llm: approvals never reach Jev or the LLM | 3.5 table (approval row) | proved; bounded 12 |
| D_irreversible_rule_or_gate | 3.5 step 4 | proved |
| D_check_only_approval | 3.5 | proved |
| D_jev_scope: Jev only for reversible low-risk kinds and only when enabled | 3.5 step 2, R9 | proved |
| D_rule_first: an active rule decides before any other step | 3.5 step 1, R4, R10b | proved |
| D_review_between_decisions, D_review_before_next: RULE_REVIEW comes before the next decision | 3.5 step 3, R5 | proved |
| D_decided_by, D_by_is_step, D_by_only_on_decision: who may decide each kind | 3.5 | proved |
| D_rule_decision_has_rule, D_allow_decides | 3.5 step 1, allow list | proved |
| D_gate_reason: the gate only for an approval with no match, an irreversible decision, or an LLM answer outside the closed set | 3.5 step 4, R4 | proved |
| D_llm_entry: the LLM step only after Jev passed or when Jev does not apply | 3.5 | proved |
| D_approval_token: an approval gate closes only with a fixed token | 3.5 gate answer row | proved |
| D_llm_then_review, D_human_then_review | 3.5 step 3, R5 | proved |
| D_rule_writer: the rule store is written only by RULE_REVIEW | 3.1 decision rule store | proved |
| L_review_done | R5 | proved (ranked) |
| L_routed: a decision is settled or waits at the gate | R6 | bounded 12 |
| R_by_rule, R_by_allow, R_by_jev, R_by_llm, R_by_human, R_free_text_answer, R_approval_gate_open, R_learned_both, R_jev_off_llm | 3.5 | witnessed @3-8 |

### lifecycle.fsl

| Property | Spec | Result |
|---|---|---|
| P_one_record: at most one lifecycle record (E1 replaces) | Appendix A E1 | proved |
| P_running_no_record | Appendix A S2, return | proved |
| P_record_set_e1, P_record_clear_s2 | Appendix A E1, S2 | proved |
| P_phase_edges: phases change only along the Appendix A / 3.2 edges | Appendix A, 3.2 Orchestrator | proved |
| P_trig_on_s9, P_trig_off_e7, P_trig_running, P_collector_with_trigger | Appendix A S9, E7, away; O8 | proved |
| P_e3_exit, P_e3_timeout_only_unstopped | Appendix A E3 | proved |
| P_away_skips_e5, P_shutdown_end, P_away_state | Appendix A away mode | proved |
| P_s6_exit (return -> running, day start -> S7), P_s6_no_record, P_s6_complete | Appendix A S6, return | proved |
| P_handoff_written_e6, P_handoff_consumed_s8, P_handoff_before_s9 | Appendix A E6, S8; K, R12 | proved |
| P_no_midday_rollover, P_rpend_consumed, P_rpend_set | 3.2 Orchestrator, O2, S7 | proved |
| P_stopped_absent, P_mark_stopped: stopped only after confirmed absent, only in E3 / S6 | Appendix A E3, E4, S6 | proved |
| P_adapter_stop: adapter stop only in E3 for an idle worker with STOP <k> | Appendix A E3 | proved |
| P_resume_stopped: only S6 resumes, only stopped sessions, after S2 | Appendix A S6 | proved |
| P_notify: notify only to idle workers; E2 once per worker under a record, tick only when actionable (raw inputs) | 3.1 tick, actionable, notify; E2 | proved |
| P_can_issued: step 0 (no work CAN action under a record) and CAN only when one exists | 3.2 step 0, 1 | proved |
| P_stop_kind, P_stop_kind_away | 3.2 step 0, E1 | proved |
| P_wait_reason: WAIT only with a wake source, no work CAN, no record, no rollover reason | 3.2 step 4, R11(1) | proved |
| P_roll_reason: rollover only for reason 1 / 2, never with a work CAN or a record; missing evidence never counts | 3.2 steps 1-3, R13 | proved |
| P_r14_no_empty_wake: a notified worker whose inputs did not change never gets WAIT first | R14 | proved |
| L_stop_reached: a worker reaches STOP <k> (or is gone / record released / off) | Appendix A E2 | bounded 12 (main), 10 (E3 start, 2 workers) |
| L_e3_completes: E3 finishes without the timeout | Appendix A E3 | bounded 12 (main), 10 (E3 start, 2 workers) |
| L_day_end: E1 reaches off or away | Appendix A | bounded 12 (main), 12 (away start, 1 worker) |
| L_day_start: S1 / S2 reach running | Appendix A S1-S10, return | bounded 12 (main: the return path from S2), 14 (off start, 1 worker: from S1), 12 (away start, 1 worker) |
| L_r6_woken: an idle worker with a work CAN is woken by tick | R6 | bounded 12 (main) and in each variant |
| L_rpend_at_day_start | 3.2 Orchestrator, S7 | bounded 14 (off start, 1 worker) |
| R_* (14 witnesses: day end then day start, away and return, timeout paths, E3 marks a crashed worker, S6 report, handoff consumed, rollover when allowed, pending rollover while prohibited, worker WAIT / CAN / ROLLOVER) | Appendix A, 3.2 | witnessed @1-22 (results/lifecycle-verify-depth32.txt) |
| X_r14_no_repeat_stop | R14, Appendix A E2 | violated @5 (defect D1) |
| X_r14_any_wake | R14, 3.1 tick | violated (defect D2) |

## Liveness

fslc checks `leadsTo P ~> Q` under weak fairness of the actions declared
`fair action`. A ranked `leadsTo` (`decreases ... helpful a()`) is proved for
all depths by the induction engine; an unranked one is checked on lasso-shaped
runs up to the stated depth. Fairness assumptions, per model:

- task: `wake` (bd returns a dated task by itself) and `unblock` (baton issues
  it once no blocker is open) are fair. Nothing else.
- request: `plan`, `start_work`, `replan` (baton issues them) are fair. The
  agent's work (`submit`, `wait_human`) and the human (`accept`, `reject`,
  `resume_work`) are not; a never-fair `elsewhere` action stands for time
  passing, so fairness actually matters.
- routing: every ladder step baton runs and `rule_review` are fair; scene
  arrival, the human gate answer, `set_jev`, `set_allow` and `elsewhere` are
  not.
- lifecycle: tick's notify, the worker's `next` / `done`, every day start and
  day end step, adapter stop (`e3_stop`: assumes adapter stop eventually
  succeeds), adapter resume per (worker, ok) (a worker is eventually resumed or
  reported after 3 failures), and the allowed rollover's completion are fair.
  Never fair: `env` (task-store inputs), `crash`, `orch_dies`, `e3_timeout`,
  `start`, `begin_day_end`, `begin_away`, `begin_return`, `set_flag`,
  `orch_threshold`.

Sanity check that the liveness properties can fail: with the E3 rule of the
first version (mark stopped only after STOP <k>), `L_e3_completes` is violated
(a worker crashes before STOP <k>; only the never-fair timeout leaves E3):
`results/lifecycle-live-sanity-oldE3.txt`.

## Mutation

| Model | Catalog and what was sampled | Judged | Killed | Kill rate | Raw |
|---|---|---|---|---|---|
| `task.fsl` | fslc builtin catalog, all mutants, BMC depth 10, on `results/variants/task-mut.fsl` (= `task.fsl` without the two `X_` lines) | 784 (all) | 510 | 65.1 % (first version 37.6 %) | `results/task-mutate.txt` |
| `request.fsl` | builtin, all, depth 14 | 203 (all) | 190 | 93.6 % | `results/request-mutate.txt` |
| `routing.fsl` | builtin, all, depth 10 | 265 (all) | 239 | 90.2 % | `results/routing-mutate.txt` |
| `lifecycle.fsl` | external catalog (below), 822 mutants covering every action and every definition guards read; 797 judged | 797 | 618 | 77.5 % | `results/mutation/lifecycle-mutation-summary.txt` |

`fslc mutate` checks invariants, `trans`, reachables and `leadsTo` of the
mutated model; deadlocks are only warnings, so a mutant that disables a step
is killed only by a reachable or a `leadsTo`.

**Lifecycle catalog and sampling.** The builtin catalog takes mutants in source
order with no offset, and one two-worker verification takes minutes, so
`results/mutation/genmut.py` generates an external catalog
(`--from`, full mutated spec per mutant) over every action and every definition
the guards read (`dec`, `actionable`, `anyRec`, `stopk`, `allStopped`):
requires remove / negate, assignment remove, `==`/`!=` flip, `and`/`or` swap,
`not` removal, bool flip, integer +1, enum swap (all other members; for `Phase`
only the neighbours in declaration order and `Running`), fair remove, and the
token operators on the init block. Judging is staged
(`results/mutation/lcmut.py`): stage A runs every mutant on a one-worker
variant starting in `running` (depth 8); stage B sends each survivor only to
the one-worker variants whose start state reaches its action within depth 8
(E3 with a working worker, E5, off, S6 after an E4, away; mapping in
`OWNER_VARIANTS`); stage A2 judged the mutants left unjudged when two stage-A
shards were stopped to respect a machine load limit. Each variant's start
state is a reachable state of `lifecycle.fsl`; its unreachable-at-that-depth
reachables are removed so that the baseline verifies. Not judged: 25 mutants
the generator could not place in the variants (19 init lines inside the
model's `forall` block, which the variants write per worker; 6 lines inside
the `forall` blocks of `e1` / `s2`); listed in the summary. Not
covered: the two-worker variants (`e2-w2-d6`, `s6b-w2-d6`, prepared in
`results/mutation/`) were not run within the time and load budget, so mutants
that only a second worker can expose (the `forall` in `e2_done`, `s6_done`)
were judged with one worker only. Wall time: about 100 minutes for all four
models together (the lifecycle stages ran at most 2 fslc processes at once
after the load limit).

**Survivors, explained** (per mutant in the raw files):

- `task.fsl` (274), classified by `results/mutation/explain.py`: each survivor
  is rebuilt and compared with `fslc diff --depth 10` (both refinement
  directions). 36 equivalent (no semantic change: redundant guards such as
  `start`'s status test, dead branches of `wake` / `undefer`), 39 ghost-only
  (writes of `act` / `gone` / `rc`), 16 init (the mutated initial state is a
  reachable state, or `confirm_asked`, an informational field), 102 subset
  (the mutant only removes behaviour: a safety property cannot kill it; a
  stronger reachable could), 81 superset (adds behaviour no property
  forbids). The superset group, reviewed by cluster: `drop` / `close` of a
  task in a state that only changes ghosts (closing a closed task, `close` of
  an unstarted own task, indistinguishable in state from `drop`); `release`
  of a closed task, indistinguishable in state from `reopen`; the
  `user-feedback` label put on a closed task; `started` left set after a
  release (an informational field once nobody holds the task). None of them
  contradicts a spec statement; the last two are informational fields the
  reference does not constrain either. List: `results/task-mutation-survivors.txt`.
- `request.fsl` (13): 8 bound-only (type ranges), 2 init values of the fixed
  fields and 2 removals of their write in `receive` (the value is a free
  choice; only constancy matters, checked by `Q_fixed_fields`), 1 ghost init
  (`received`).
- `routing.fsl` (26): 2 bound-only; 18 init (the mutated initial state is
  reachable: a decision in progress, a learned rule, ...); 2 stutters (Jev's
  Mid result and an out-of-set LLM answer loop back to the same step: a
  subset that fairness still lets progress); 4 `set_jev` guard changes
  (`jev_on` is read only when the rule store misses, so changing it in other
  steps is equivalent).
- `lifecycle.fsl` (179): 114 liveness-only (fair removed, or a step disabled
  / stalled: the lifecycle mutation oracle has no `leadsTo`, too slow for
  ~800 mutants; the same steps are covered by the bounded `leadsTo` runs),
  19 env-subset (restricts a never-fair environment action), 15 ghost-only
  (the `woke` / `chg` ones are killed only by the excluded `X_r14`
  properties), 8 init-reachable, 7 now killed by `P_last_recorded` and
  `P_handoff_region` (added after the run from these survivors), 6 related to
  defect D1 (a stale last action after a resume), 5 equivalent, 2 shared-def
  (`stopk()` read by `P_adapter_stop`; that property now uses the raw
  variables), 1 masked (E4 -> off is also the orchestrator-death edge), 1
  subset, 1 minor gap (a resumed session's adapter state is not stated by
  any property). The variant files in `results/mutation/` are the snapshots
  judged in this run, taken before `P_last_recorded`, `P_handoff_region` and
  the raw-variable `P_adapter_stop` were added; the kill rate is therefore a
  lower bound for the current model.

## Known limits and abstractions

- Bounds: task one task, request one request (counters saturate at 2),
  routing one decision at a time with two keys, lifecycle two workers. All
  invariants and `trans` properties of all four models are proved by
  induction (unbounded within the model); ranked `leadsTo` too.
- Lifecycle liveness is bounded, not proved: the progress arguments need more
  than one helpful action and the checker accepts one. The main model starts
  in `running`; within depth 12 it reaches S2 only by away and return, so the
  day start from S1 and `L_rpend_at_day_start` are checked only from the
  one-worker variant that starts at `off`; their two-worker behaviour is
  covered by the safety proofs only. In the `off` variant `L_stop_reached`
  and `L_e3_completes` are vacuous (no record is set within depth 14).
- Lifecycle task store = three per-worker inputs (`can`, `held`, `ctx`) that
  change at any time. Adapter state is Absent / Idle / Working (no
  `starting`, `dialog`, `exited`, `unknown`); worker session states are
  Active / Stopped (no `resuming`, `rollover_requested`, `retiring`,
  `retired`); a worker rollover restarts the slot with fresh context. RETIRE,
  R12's spacing and daily limits, throttling and the content of the
  handoff (one flag) are not modeled. Step failures with "REPORT and stop at
  that step" are not modeled; the orchestrator session ending mid-shutdown is
  (`orch_dies`).
- S6 reading (Appendix A leaves it open): a worker that S6 resumed with `ok`
  and that died again in the same S6 is marked stopped but not resumed again
  in that S6 (`done6`). Under the other reading (resume it again) a crash loop
  keeps S6 from finishing, and `L_day_start` would fail.
- Routing: "always followed by RULE_REVIEW" is modeled as "RULE_REVIEW is the
  role's next action" (no new decision starts first). Accuracy of Jev and the
  LLM, thresholds, and "Jev only on short facts" are outside the model.
- Task authority properties (A1-A13) state the reference wrapper's rules as
  its comments document them; the spec does not list actor rules.
- Ghost variables (`act`, `gone`, `rc` in task; `by`, `tok` in routing;
  `received` in request; `astop`, `woke`, `chg`, `to4`, `de_done`,
  `ret_done` in lifecycle) are never read by a guard. `AUX_*` invariants are
  induction helpers, not spec properties.

## Defects found

The spec text was not changed. Each item has a counterexample or witness in
`results/` and a suggested fix.

Spec defects:

- **D1. E2 re-sends a STOP the worker already has (Appendix A E2, R14).** E2
  notifies "each worker that is idle now". A worker that was working at E1
  finishes its action during E2, gets `STOP <k>` from its `next` and goes idle;
  E2 then notifies it, and its next `next` returns the same `STOP <k>`: an LLM
  wake-up R14 counts. Counterexample (5 steps): begin day end, tick notifies
  worker 1, E1, worker 1 `next` -> STOP day_end, E2 notifies worker 1
  (`results/lifecycle-X_r14_no_repeat_stop.txt`). Suggested fix: E2 notifies
  only idle workers whose last action is not `STOP <k>` issued under the
  current record (identify the record instance in L1, so a STOP from an
  earlier record of the same kind does not count either).
- **D2. R14 = 0 cannot be guaranteed when inputs change between `tick` and
  `next` (section 1 R14, 3.1 tick).** tick notifies a worker whose `decide()` is
  actionable; before the woken worker runs `next`, another write (another
  worker takes the task, the wake source changes) can make its `decide()`
  WAIT. Counterexample: `results/lifecycle-X_r14_any_wake.txt`. With the
  inputs unchanged the property holds (`P_r14_no_empty_wake`, proved).
  Suggested fix: R14 counts a wake-up only if the L1 input snapshot of the
  notify equals that of the first `next`; or state R14 as a rate with the race
  counted separately.
- **D3. "deferred only for a human-held wait" conflicts with I1-I10 (3.2
  Task).** The ported rules defer an agent's task waiting for usage and park an
  agent's own task with a date (`wake_to`, I10); I10 is meaningless otherwise.
  Witnesses: `X_agent_task_deferred`, `X_agent_task_dated` (2 steps,
  `results/task-verify-depth10.txt`). Suggested fix: say "deferred: a wait
  for a date or for usage; a task held by the user is deferred only with a
  date (I8)", or drop agent defers and I10 together.
- **D4. "the next tick retries from it" cannot happen while the trigger is
  off (Appendix A, preamble).** A failed step stops and waits for the next
  `tick`, but the trigger is disabled from E7 until S9: a failure at E8 or at
  S1-S8 of a day start after a day end is never retried. Found by reading;
  step failures are not modeled. Suggested fix: steps before S9 and after E7
  are retried by the next `baton next` of the orchestrator (or by the human),
  not by `tick`.

Ambiguities (modeled one way, stated in "Known limits"):

- **D5. S6 and a session that dies again right after its resume.** "ok ->
  next worker" vs "absent -> mark stopped and resume". The model does not
  resume it again in the same S6; the other reading allows an endless
  resume / crash loop. Suggested fix: count every resume attempt (not only
  failures) toward the 3 tries.
- **D6. "always followed by RULE_REVIEW" (3.5 step 3).** Modeled as "the
  role's next action"; if another decision may come first, a repeated scene
  can reach the LLM again before the rule exists. Suggested fix: say "is the
  role's next action".

Findings in the ported reference rules (not the spec; the model keeps the
reference behaviour and records the counterexample):

- **T1. A worker may defer or undefer another live worker's task.**
  `defer(until=false)` and `undefer` check only that the actor is an agent,
  against the reference's own rule "a worker may not stop another worker's
  task". Counterexample (2 steps): AgentA starts, AgentB defers it
  (`results/task-X_A3_worker_scope.txt`). Suggested fix: both require the
  actor to be the holder (or the remembered holder) or the orchestrator.
- **T2. `drop` closes a user-feedback task without a recheck.** `close` and
  `ask_user` require a recheck for a user-feedback task closed by an agent;
  `drop` (not started) does not, so the user's feedback can be closed with no
  record (R15). Counterexample (2 steps): mark user feedback, the orchestrator
  drops it (`results/task-X_A6_feedback_recheck_any.txt`). Suggested fix:
  `drop` refuses a user-feedback task, or requires the recheck text too.

First-version defects that the current spec has fixed and the models now
check: work CAN vs actionable (`P_can_issued`, `P_notify`, `P_roll_reason`),
E1 replaces any record (`P_one_record`), E3 marks absent workers stopped
(`L_e3_completes`, `R_e3_absent_marked`; the old rule fails the liveness, see
"Liveness"), decide() step 0 (`P_can_issued`, `P_stop_kind`).
