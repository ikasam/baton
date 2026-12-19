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
| `lifecycle.fsl` | orchestrator day start / day end / away / return / pause / resume with 2 worker sessions: lifecycle records, worker `decide()` (step 0 and the rollover predicate), tick / notify, adapter stop / resume, the orchestrator rollover flag, handoff, L7 collector | 1 (R6, R11(1), R13, R14), 3.1, 3.2, Appendix A |
| `request.fsl` | request lifecycle (states only) | 1 (R1-R3), 3.2 Request |
| `routing.fsl` | the decision ladder: rule store, allow list / precondition, Jev, LLM judgment, human gate, RULE_REVIEW | 1 (R4, R5, R10b), 3.1 decision rule store, 3.5 |
| `results/*.txt` | raw command output; line 1 is the exact command, run from the repo root | |
| `results/variants/` | derived models used by single runs (liveness from other start states, the task mutation copy) | |
| `results/mutation/` | lifecycle mutation: the variants, the mutant generator and driver, the merged result | |

## How to run (from the repo root)

No property is expected to fail any more (the `X_` properties of the first
review became passing properties once the spec was fixed; see "Defects").

```
fslc check spec/task.fsl
fslc verify spec/task.fsl --depth 10 --vacuity error
fslc verify spec/task.fsl --engine induction --depth 10 --vacuity error

fslc check spec/request.fsl
fslc verify spec/request.fsl --depth 16 --vacuity error
fslc verify spec/request.fsl --engine induction --depth 16 --vacuity error

fslc check spec/routing.fsl
fslc verify spec/routing.fsl --depth 12 --vacuity error
fslc verify spec/routing.fsl --engine induction --depth 12 --vacuity error

fslc check spec/lifecycle.fsl
# safety, unbounded (all invariants and trans properties); the exact
# --exclude-property list (every leadsTo and reachable property) is on
# line 1 of results/lifecycle-verify-induction.txt
fslc verify spec/lifecycle.fsl --engine induction --depth 3 --exclude-property ...
# reachability witnesses and safety to depth 32 (several minutes)
fslc verify spec/lifecycle.fsl --depth 32 --exclude-property ...   # see results/lifecycle-verify-depth32.txt
# liveness (bounded; see "Liveness")
fslc verify spec/lifecycle.fsl --depth 12 --exclude-property ...   # see results/lifecycle-live-running-d12.txt
fslc verify spec/results/variants/lc-e3w-w2-live.fsl --depth 10 ...
fslc verify spec/results/variants/lc-off-w1-live.fsl --depth 14 ...
fslc verify spec/results/variants/lc-away-w1-live.fsl --depth 12 ...

fslc mutate spec/task.fsl --depth 10 --max-mutants 5000
fslc mutate spec/request.fsl --depth 14 --max-mutants 5000
fslc mutate spec/routing.fsl --depth 10 --max-mutants 5000
```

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
runs for leadsTo); **witnessed @N** = reachable at step N. Raw files:
`results/<model>-*.txt`.

### task.fsl

| Property | Spec / source | Result |
|---|---|---|
| I1-I4, I6-I10 (I5 unused) | 3.2 Task (invariants of the reference) | proved; bounded 10 |
| AUX_wake_to_agent (helper) | none | proved |
| A1 only the orchestrator dispatches (new holder as hooked) | 3.3 DISPATCH, R11(3); reference | proved |
| A2 in_progress is entered only by the agent that becomes holder, on its own or an unassigned task | reference (start) | proved |
| A3 a worker never takes or reassigns another live worker's task | C (EPIC owner end to end); reference | proved |
| A3c a worker brings a deferred or parked task back only if it holds it or is its remembered holder | 3.2 Task (T1) | proved |
| A4 the user's open task leaves the user only by the orchestrator | reference (release never on the user's task) | proved |
| A5 closing only by the user, the holder or the orchestrator; the orchestrator never closes a live worker's started task | reference (close) | proved |
| A3b a worker never changes the status of another live worker's task (defer / undefer only its own), except the mechanical unblock | 3.2 Task (T1) | proved |
| A6 closing or dropping a user-feedback task records a recheck (the user closing it is exempt) | 3.2 Task (T2), R15 | proved |
| A7 the user only closes or reopens | reference | proved |
| A8 a blocker is added only by the holder or the orchestrator | 3.3 event table; reference | proved |
| A9 deferred only by an agent; the user's task only by the orchestrator | reference, I8 | proved |
| A10 events outside the wrapper change no holder (except giving an open task to the user) and change status only by a dated wake | 3.1 "all writes go through baton" | proved |
| A11 needs-reply is set only when a task is given to the user | reference | proved |
| Operation contracts on the ghost `op` (precondition and effect of each operation of the reference wrapper): C_op_recorded (every step records its operation), C_handoff, C_give_user, C_start, C_ask_user, C_block, C_blockers_close, C_unblock, C_takeback, C_defer, C_close, C_drop, C_mark_feedback, C_release (a blocked task only by the orchestrator for a verified gone holder), C_wake, C_undefer, C_reopen; events outside the wrapper record `act == NoOne` | reference wrapper; 3.2 Task | proved |
| A12 ask-user closes the work task, which was hooked / in progress and held by the asker | reference (ask_user) | proved |
| A13 a started task of a live worker leaves it only by its own release, a verified-gone holder, or a dated park that remembers it | C; reference | proved |
| E1 a closed task only reopens (open, unassigned, not started) | reference | proved |
| E2 deferred is entered only from open / hooked / in_progress | reference | proved |
| E3 started is set only by the holder starting | reference | proved |
| E4 a new agent holder starts fresh | reference | proved |
| E5 taking back an in-progress task changes the holder | reference (takeback) | proved |
| E6 a new worker holder gets the task hooked or in progress | reference | proved |
| E7 in_progress <=> started; hooked => not started | reference | proved |
| E8 every deferred task is dated and waits on no other task | 3.2 Task (D3) | proved |
| U1 undefer restores a task (never closes or re-parks it); a parked task goes back to its remembered holder as hooked | 3.2 Task; reference undefer | proved |
| L_snooze_returns: a dated defer returns by itself | I8's reason | proved (ranked, helpful `wake`) |
| L_unblock_window: the blocked window ends | R6 for the owner; 3.3 | bounded 10 |
| R_* (15 witnesses: confirm asked, unblock window, user blocked / snoozed, takeback of a gone holder, a dated park of an agent's task, each authority actually usable, ...). Every positive-authority witness names the executed action through the ghost `op` (for example `R_worker_undefers` needs `op == OUndefer`), so another path to the same state cannot stand in for it | 3.2 | witnessed @1-3 |

### request.fsl

| Property | Spec | Result |
|---|---|---|
| Q_edges: only the edges of 3.2; created only by RECEIVE | 3.2 Request | proved; bounded 16 |
| Q_accepted_leaves_only_rejected: accepted is left only by a withdrawn acceptance (`withdraw_accept`, bt-rcq.52), which rejects; it replaced `Q_accepted_final` | 3.2 | proved |
| Q_fixed_fields: criteria and due never change after RECEIVE (incl. rejected -> planned) | 1 (unit of a request), 3.2 | proved |
| Q_wh_entry_counted, Q_wh_only_on_entry, Q_wh_counted: every entry into waiting_human is counted, nothing else | R3, 3.2 | proved |
| Q_rejection_counted, Q_rejection_only_on_reject (a rejection is counted on `reject` and on `withdraw_accept`), Q_rejected_counted | R1 | proved |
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
| D_op_rule_hit, D_op_rule_miss, D_op_check, D_op_jev (Mid -> LLM; Yes / No decide), D_op_llm (in-set answer decides and RULE_REVIEW follows; out-of-set answer -> gate, never back to the LLM), D_op_gate, D_op_review (a rule is stored exactly when the result is "rule"), D_op_scene, D_op_set_jev, D_op_set_allow, D_op_input, D_op_else, D_op_recorded, D_inputs_by_env: each step's outcome stated on the executed operation `rop` and its input | 3.5 | proved |
| R_llm_escalates, R_jev_passes_on, R_review_no_rule | 3.5 | witnessed @3-5 |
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
| P_away_skips_e5 (E5, E6, E8 only by a day end; E7 also by a pause), P_shutdown_end (away ends in away, pause in E7, a day end in E5), P_away_state | Appendix A away mode, pause mode | proved |
| P_paused_state: Paused has the away record, mode pause, trigger and collector off; AUX_pause_no_ho: a pause writes no handoff | Appendix A pause mode | proved |
| P_s6_exit (return -> running, resume after a pause -> S9, day start -> S7), P_s6_no_record, P_s6_complete (a stopped worker left by S6 was reported after three failures), P_s6_reconciled (S6 does not finish while an active session is absent) | Appendix A S6, return | proved |
| P_s6_reported_after_three: in S6 a stopped worker is given up only with three failures; P_s6_fresh: S2 resets the failure count and reports | Appendix A S2, S6 | proved |
| P_handoff_written_e6, P_handoff_consumed_s8, P_handoff_before_s9 | Appendix A E6, S8; K, R12 | proved |
| P_no_midday_rollover, P_rpend_consumed, P_rpend_set, P_s7_consumes_rpend (S7 and an allowed rollover clear the pending rollover) | 3.2 Orchestrator, O2, S7 | proved |
| P_stopped_absent, P_mark_stopped: stopped only after confirmed absent, only in E3 / S6 | Appendix A E3, E4, S6 | proved |
| P_adapter_stop: adapter stop only in E3 for an idle worker with STOP <k> | Appendix A E3 | proved |
| P_resume_stopped: only S6 resumes, only stopped sessions, after S2; P_resume_idle: a resumed session is idle and about to run next | Appendix A S6, 3.1 resume | proved |
| P_absent_keeps_last: a session becomes absent (crash, adapter stop) without an action being issued | Appendix A E3 | proved |
| Operation contracts on the ghost `lop` / `low` (the operation each step performed and its worker, as L1 records it): P_op_tick_notify, P_op_e2_notify (notify only to an active idle session; tick only when actionable and no record; E2 once and not after STOP <k> of this record), P_op_adapter_stop, P_op_resume, P_op_mark, P_op_issue, P_op_issue_kind, P_op_done, P_op_env_crash, P_op_begin, P_op_e1 (E1 starts a fresh record instance: no worker counts as notified or as having STOP <k>), P_op_roll_fresh (a worker rollover's successor starts with fresh context), P_op_e6 (E6 writes the open items `items`), P_answers_by_env (the resume answer `rok` and `items` change only by `env_answers`), P_op_env_answers (`env_answers` changes no task-store input), P_op_recorded (every step records its operation), P_step_table (every day start / day end step moves from its own phase to the phase Appendix A gives; in-phase operations keep the phase) | Appendix A, 3.1 notify / stop / resume, 3.2 | proved |
| P_notify: notify only to idle workers; E2 once per worker under a record, tick only when actionable (raw inputs) | 3.1 tick, actionable, notify; E2 | proved |
| P_can_issued: step 0 (no work CAN action under a record), CAN only when one exists, and only to an active session that is working and about to run next | 3.2 step 0, 1 | proved |
| P_issue_ready, P_issued_ends_turn, P_turn_end: any action is issued only to an active session inside its turn at next; WAIT / STOP / ROLLOVER end the turn, a work CAN starts acting, and only next ends a turn | 3.2, 3.3 | proved |
| P_stop_kind, P_stop_kind_away | 3.2 step 0, E1 | proved |
| P_wait_reason: WAIT only with a wake source, no work CAN, no record, no rollover reason | 3.2 step 4, R11(1) | proved |
| P_roll_reason: rollover only for reason 1 / 2, never with a work CAN or a record; missing evidence never counts | 3.2 steps 1-3, R13 | proved |
| P_r14_no_empty_wake: a notified worker whose inputs did not change never gets WAIT first (R14 counts only that case) | R14 (D2) | proved |
| P_r14_no_repeat_stop: no notify wakes a worker that already got STOP <k> under the current record instance | R14, Appendix A E2 (D1) | proved |
| P_stop_instance: the record-instance flag means the last action is STOP of the active record's kind | Appendix A E2 | proved |
| P_s6_absent_again_counts: a session resumed with ok and absent again counts as a failed attempt and stays eligible for another resume until the third failure | Appendix A S6 (D5) | proved |
| L_stop_reached: a worker reaches STOP <k> (or is gone / record released / off) | Appendix A E2 | bounded 12 (main), 10 (E3 start, 2 workers) |
| L_e3_completes: E3 finishes without the timeout | Appendix A E3 | bounded 12 (main), 10 (E3 start, 2 workers) |
| L_day_end: E1 reaches off, away or paused | Appendix A | bounded 12 (main), 12 (away start, 1 worker; re-run with the pause) |
| L_day_start: S1 / S2 reach running | Appendix A S1-S10, return | bounded 12 (main: the return path from S2), 14 (off start, 1 worker: from S1), 12 (away start, 1 worker) |
| L_r6_woken: an idle worker with a work CAN is woken by tick | R6 | bounded 12 (main) and in each variant |
| L_rpend_at_day_start | 3.2 Orchestrator, S7 | bounded 14 (off start, 1 worker) |
| R_* (18 witnesses: the pause's `R_paused_state`, `R_pause_resume_running`, `R_pause_day_start` (a resume on another day is a day start from Paused; witnessed @9, @16, @12); day end then day start, away and return, timeout paths, E2 skipping a worker that already has STOP <k>, E3 marks a crashed worker, S6 report, handoff consumed, rollover when allowed, pending rollover while prohibited, worker WAIT / CAN / ROLLOVER) | Appendix A, 3.2 | witnessed @1-22 (results/lifecycle-verify-depth32.txt) |

## Liveness

fslc checks `leadsTo P ~> Q` under weak fairness of the actions declared
`fair action`. A ranked `leadsTo` (`decreases ... helpful a()`) is proved for
all depths by the induction engine; an unranked one is checked on lasso-shaped
runs up to the stated depth. Fairness assumptions, per model:

- task: `wake` (bd returns a dated task by itself) and `unblock` (baton issues
  it once no blocker is open) are fair. Nothing else.
- request: `plan`, `start_work`, `replan` (baton issues them) are fair. The
  agent's work (`submit`, `wait_human`) and the human (`accept`, `reject`,
  `withdraw_accept`, `resume_work`) are not; a never-fair `elsewhere` action stands for time
  passing, so fairness actually matters.
- routing: every ladder step baton runs and `rule_review` are fair, as
  scheduling only (the actions have no parameters). Their inputs (Jev's score
  `jscore`, the LLM's answer `lans`, the review result `rvw`) are state set by
  the never-fair `judge_input`, so no outcome is ever assumed to come
  eventually. Scene arrival, the human gate answer, `set_jev`, `set_allow` and
  `elsewhere` are not fair.
- lifecycle: tick's notify, the worker's `next` / `done`, every day start and
  day end step, adapter stop (`e3_stop`: assumes adapter stop eventually
  succeeds), adapter resume per worker (scheduling only: whether it succeeds is
  the state `rok[w]` set by the never-fair `env_answers`; a worker is resumed or
  reported after 3 failures whatever the adapter answers), E6 (whether open
  items exist is the state `items`, also set by `env_answers`), and the allowed
  rollover's completion are fair.
  Never fair: `env` (task-store inputs), `crash`, `orch_dies`, `e3_timeout`,
  `start`, `begin_day_end`, `begin_away`, `begin_pause`, `begin_return`, `begin_resume`, `set_flag`,
  `orch_threshold`.

Sanity check that the liveness properties can fail: with the E3 rule of the
first version (mark stopped only after STOP <k>), `L_e3_completes` is violated
(a worker crashes before STOP <k>; only the never-fair timeout leaves E3):
`results/lifecycle-live-sanity-oldE3.txt`.

## Mutation

| Model | Catalog and what was sampled | Judged | Killed | Kill rate | Raw |
|---|---|---|---|---|---|
| `task.fsl` | fslc builtin catalog, all mutants, BMC depth 10, after completing the operation contracts C_* (every operation, precondition and effect) | 1062 (all) | 844 | 79.5 % (with the first contracts 71.8 %; before the contracts 57.3 %; first version 37.6 %) | `results/task-mutate.txt` |
| `request.fsl` | builtin, all, depth 14 | 222 (all) | 208 | 93.7 % | `results/request-mutate.txt` |
| `routing.fsl` | builtin, all, depth 10 (after the outcome contracts) | 442 (all) | 404 | 91.4 % | `results/routing-mutate.txt` |
| `lifecycle.fsl` | external catalog (below), 1021 mutants (1013 before `env_answers`; 840 before the operation ghost) covering every action and every definition guards read; 1000 judged | 1000 | 899 | 89.9 % | `results/mutation/lifecycle-mutation-summary.txt` |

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
reachables are removed so that the baseline verifies. Not judged: 20 init
mutants (lines inside the model's `forall` init block, which the variants
write per worker); listed in the summary. Not covered: the two-worker
variants (`e2-w2-d6`, `s6b-w2-d6`, prepared in `results/mutation/`) were not
run within the time and load budget, so mutants that only a second worker can
expose (the `forall` in `e2_done`, `s6_done`)
were judged with one worker only. Wall time: about 100 minutes for all four
models together (the lifecycle stages ran at most 2 fslc processes at once
after the load limit).

**Rounds and how the final table is built.** The first run (above) judged the
catalog `results/mutation/catalog.json`. After the spec fixes, only the 169
mutants of the six changed actions (`next_stop`, `e1`, `e2_notify`,
`e2_done`, `s2` for the record-instance flag `sr` of D1, `s6_reconcile` for
D5) were re-judged (`catalog-rerun.json`, variants in `rerun/`). Then a review
found that `genmut.py` placed a mutation by its occurrence rank among
identical lines of the whole file: when a variant's init block holds a
different value (`phase = S6` instead of `phase = Running`), the rank shifts
and the mutation lands in another action (the removal of `phase = Running`
in `s10` was applied to `orch_rollover_done`). The generator now places each
mutation inside its owning action, definition or init block at the same rank
among that owner's identical lines, and refuses (lists as not placed) a
mutant whose owner does not hold the line as often as the model does.
`results/mutation/audit_placement.py` replayed the old matcher on the exact
variant files of both earlier runs: 13 judgments had been applied outside
their owner (5 in the first run, all on the S6 variant: `s7`'s `rpend` line
and `s10`'s `phase = Running`; 8 in the re-run: `e1`'s `sr[w] = false` landed
in `s2`, `e2_done`'s `phase = E3` in the E3 variant's init); they are listed
in `misplaced-first-run.json` / `misplaced-rerun.json` and discarded. Round 3
(`round3/`: catalog regenerated from the current model, six rebuilt one-worker
variants) re-judged 43 mutants with the fixed matcher: the 13 misplaced ones,
all 24 of `s6_reconcile` (its property changed) and the mutants that the old
matcher could not place at all (in the `forall` blocks of `e1` / `s2`). Result:
5 judgments changed from survived to killed (the three `s10` `phase = Running`
mutants, and `s6_reconcile`'s `done6` removal and `and`/`or` swap, now killed
by the strengthened `P_s6_absent_again_counts`), none from killed to
survived, 30 unchanged, 8 judged for the first time (3 killed). The final
table (`round3/merged-final.json`, built by `results/mutation/combine.py`)
takes for each mutant of the current catalog its newest valid judgment: round
3, else the re-run, else the first run (mutants are matched across catalogs
by owner, operator, old and new line).

**Rounds 4 and 5: auditing the survivor classes.** A further review showed
that survivors classed as liveness-only can add forbidden behaviour (m693 /
m695 set `done6` after one or two failed resumes, so S6 finished early; m170 /
m179 issued a work CAN to an idle or absent worker). Every survivor of the
classes liveness-only (110), depth (8), environment subset (19), masked (1)
and subset (1) was re-audited, and the safety properties that the
add-behaviour cases showed missing were added: `P_can_issued` now requires a
ready session; `P_issue_ready`, `P_issued_ends_turn`, `P_turn_end` cover
every issued action; `P_s6_complete` / `P_s6_reported_after_three` require
three failures before S6 gives up a worker and `P_s6_fresh` that S2 resets
the count; `P_resume_idle`, `P_absent_keeps_last`, `P_s7_consumes_rpend`.
Round 4 re-judged all 177 survivors on the six rebuilt one-worker variants
(427 variant runs): 53 killed. The off and S6 variants were then given start
states that exercise stale S6 counters (a worker reported by the previous
day start, with `tries = 3`) and a worker that crashed while acting, and
round 5 re-judged the 42 survivors those variants reach: 3 more killed (S2
not resetting `tries` / `done6`, resume not resetting `turn`). Of the 177
survivors, 56 died; the other 121 were reclassified with an argument each
(`results/mutation/lcclass2.py`): of the former 110 liveness-only, 36 died,
31 stay liveness-only (all are removals of `fair` only), 27 became subset, 3
env-subset, 3 equivalent, 2 subsumed. The final table takes 42 judgments
from round 5, 135 from round 4, 36 from round 3, 105 from the re-run and 502
from the first run (`round5/merged-final.json`; the variants of rounds 4-5 are
in `round5/`).

**Rounds 6 and 7: operations as explicit events.** A review showed that a
property stated on a state change misses an operation that does not make
that change: m394 let E2 notify a working session (no Idle -> Working change,
so `P_notify` did not apply) and the summary had called it subsumed by
`done`. Every action now records the operation it performed and its worker
in the ghost `lop` / `low` (as L1 does), and each operation's precondition
and effect are stated on that ghost (the operation-contract row above),
including a step table for the day start / day end steps. The ghost
`astop` was dropped (replaced by `lop == OE3Stop`). The catalog was
regenerated (`round6/catalog4.json`, 1013 mutants; the 42-value `lop` enum
is sampled like `Phase`: its neighbours and `ONone`). Round 6 re-judged the
110 non-fair survivors and the 175 mutants that are new or never judged,
on the variants each action reaches plus a cheaper depth-6 running variant
(`run-w1-d6`, so that E2 notifies are reached): 133 killed. After adding
`P_op_recorded` and the in-phase rule of the step table, round 7 re-judged
the 49 surviving `lop` mutants: all 49 killed. The final table
(`round7/merged-final.json`) takes 49 judgments from round 7, 205 from
round 6, 21 from round 5, 74 from round 4, 36 from round 3, 105 from the
re-run and 501 from the first run. Of the 121 survivors justified in the
previous round, 20 now die (all 4 subsumed, the 4 `done` mutants called
equivalent, 11 subset, 1 env-subset) and 3 disappeared with `astop`.

**Round 8: environment answers and the survivor sweep.** The resume outcome
`rok[w]` and the handoff items `items` became environment state set by the
never-fair `env_answers` (the catalog, `round8/catalog5.json`, has 1021
mutants: 32 new or changed signatures in `s6_resume`, `e6`, `env`,
`env_answers` and the init block). Before judging, the survivors of round 7
were swept with two questions: (a) does the justification excuse a wrong
outcome by fairness or liveness, (b) does the mutant perform an operation or
reach a step the spec forbids. Three gaps were found and closed with safety
properties: E1 not resetting `nt` (a stale notification flag let E2 skip a
worker; justified before as "fewer notifies, the timeout covers it") ->
`P_op_e1`; a worker rollover keeping or inventing context evidence (justified
before as "ctx is a free choice") -> `P_op_roll_fresh`; `env` recorded as
`OEnvAnswers` while changing task-store inputs -> `P_op_env_answers`. Round 8
(`round8/plan8.py`, variants in `round8/`) re-judged every mutant of the four
changed actions, the two new init mutants and every round-7 survivor that is
not a `fair` removal or a ghost write (123 mutants, each on its primary
stage-P variant, two variants for `s6_resume`, `env` and `env_answers`): 74
killed. `P_op_env_answers` was added after the stage-P run: only m107 and
m433 (run and away variants, rebuilt) were judged with it; the e5 / off / S6
variant copies in `round8/` predate it. Two mutants that round 8 left
surviving but an earlier round had killed on the depth-8 running variant
(m448, m631) were re-judged on that variant rebuilt from the current model:
m631 (`e6` moved into `running`) dies, m448 survives (subset). `combine.py
merge8` takes the newest judgment of each mutant. Of the round-7 survivors, the `e6` handoff-write
removals now die by `P_op_e6`, the rollover `ctx` mutants by
`P_op_roll_fresh`, `e1`'s `nt` removal by `P_op_e1`, `env`'s `OEnvAnswers`
record by `P_op_env_answers`.

**Round 9: every survivor class on every reaching variant.** A review found
two survivors whose class was wrong because they had been judged on too few
variants: m883 (`s6_done` waiting for `ad != Working` instead of `ad !=
Absent`) let S6 finish while an active session was absent, skipping its
reconciliation; m716 (`s1` moved into S2) fires on the return path, where S2
is entered by `begin_return`, and breaks `P_step_table`. The property
`P_s6_reconciled` (S6 does not finish while an active session is absent) was
added. Round 9 (`round9/plan9.py`, variants in `round9/`, rebuilt from the
current model) re-judged every survivor classed subset, env-subset or
equivalent, plus m716 and m883 (41 mutants), on every one-worker variant
whose baseline reaches the mutated action (for a definition: an action that
reads it), including the away / return path: 155 runs on the depth-8 running,
E3, E5, off, S6 and away variants (the depth-6 running variant was skipped:
it starts in the same state as the depth-8 one and reaches less). 8 died:
m883 (`P_s6_reconciled`), m716 (`P_step_table`, away variant), m75 (tick only
for work CAN; `R_worker_rollover`), m408 (`begin_away` keeping a stale `ret`;
`AUX_ret`, an induction helper: no guard reads `ret` outside S6), and the
four phase-guard moves of `e5`, `e6`, `e7`, `start` (stalls, killed by
reachables on the E3 variant, so the subset reading was right but they are
now counted as killed). The remaining 33 kept their class; each claim was
re-checked against the judgment on every reaching variant. Two arguments were
corrected: `s1` is no longer in the "reached only through the step itself"
rule, and the `e2_notify` `not` removal is "never enabled" (a repeated notify
would break `P_op_e2_notify`), not "fewer notifies". The final table is
`round9/merged-final.json` (`combine.py merge8`, newest judgment wins).

**Survivors, explained** (per mutant in the raw files):

- `task.fsl` (218, after completing the operation contracts), classified by
  `results/mutation/explain.py` (each survivor is rebuilt and compared with
  `fslc diff --depth 10`, both refinement directions) and
  `results/mutation/taskclass.py` (the builtin catalog does not say which
  occurrence of a token it mutated, so a line with several occurrences gives
  several candidates; a candidate that `fslc verify` rejects cannot be the
  survivor and is dropped). 58 equivalent (no semantic change: redundant
  guards such as `start`'s status test, dead branches of `wake` / `undefer`;
  the surviving `undefer ... Hooked->X` is the last branch, an agent-held
  deferred task that was not parked, which no state reaches since every defer
  parks an agent's task), 27 ghost-only (removals of the `gone` / `rc` writes
  and of `reopen`'s `act` write: the step's arguments, read by no guard), 31
  init (the mutated initial state is a reachable state, sets a ghost, or
  `confirm_asked`, an informational field), 102 subset (only behaviour
  removed; for four `close` mutants the occurrence is ambiguous but both
  candidates only remove behaviour), 0 superset. The previous round's 79
  superset and 176 `op` swaps are gone: every `op` swap now dies by the
  completed contracts (`C_ask_user`, `C_block`, `C_unblock`, `C_takeback`,
  `C_defer`, the effects added to `C_close`, `C_drop`, `C_mark_feedback`,
  `C_op_recorded`, and `act == NoOne` for the external events), and the
  release cluster (a worker, or a non-orchestrator, unassigning a blocked
  task) dies by the strengthened `C_release`. No justification relies on
  fairness (no `fair` removal survives). List:
  `results/task-mutation-survivors.txt`.
- `request.fsl` (14): 8 bound-only (type ranges), 2 init values of the fixed
  fields, 1 ghost init (`received`), and 2 removals of their write in
  `receive`. `fslc diff` reports behaviour added for those two only through
  the action's parameter (a `receive(c, d)` step whose state ignores `c` /
  `d`); `receive` runs once, from the initial state, so every state sequence
  of the mutant is the original's with `c = 0` / `d = 0`: a state-trace
  subset, no forbidden operation, and no fairness argument. The 14th, new
  with `withdraw_accept` (bt-rcq.52), is the mutant whose `requires` reads
  `AwaitingAcceptance` instead of `Accepted`: the action becomes a second
  `reject` and the edge `Accepted -> Rejected` is lost. It only removes
  behaviour (a subset), but no property distinguishes it: the properties are on
  states, and a witness of "rejected after being accepted" needs a ghost for
  "was accepted", which the model does not have (the conformance vectors and
  the CLI test cover the edge). All 14 stand; this one is a known gap.
  The other 13 are unchanged.
- `routing.fsl` (38, after the outcome contracts): 2 bound-only; 34 init (the
  mutated initial state is a reachable state, or sets a ghost: `by`, `tok`,
  `rop`, or an input `jscore` / `lans` / `rvw` that `judge_input` can set to any
  value); 2 `elsewhere` steps recorded as `RSetAllow` / `RJudgeInput`
  (equivalent: `elsewhere` changes nothing, which those operations' contracts
  also allow). The two mutants of the review (an out-of-set LLM answer
  retrying the LLM, a Jev Mid score retrying Jev) now die by `D_op_llm` /
  `D_op_jev`; their old justification relied on fairness of the outcome and
  is withdrawn.
- `lifecycle.fsl` (101, final table `round9/merged-final.json`; each with its
  argument in `results/mutation/lifecycle-mutation-summary.txt`): 31
  liveness-only (only a `fair` is removed; no transition is added; fairness is
  scheduling only, no outcome depends on it), 29 ghost-only (writes of
  `woke`, `chg`, `de_done`, `low` and the initial `lop`; none of them is read
  by a guard: `woke` / `chg` feed only the R14 property, `de_done` only
  reachables, `low` only the operation contracts and is always 0 with one
  worker), 16 env-subset (restricts a never-fair environment action: `env`
  no longer changes `ctx`, `env_answers` no longer changes `items`, `orch_dies`
  in fewer phases), 10 subset (a guard becomes stricter, or unsatisfiable
  under a proved invariant: a stall or a step that is never enabled), 7
  equivalent (argued from proved invariants), 7 init-reachable, 1 allowed (a
  stale last action after a resume; E3 checks the STOP's kind). Every
  subset, env-subset and equivalent survivor was judged on every one-worker
  variant that reaches its action (round 9). Sweep result: no justification
  excuses a wrong outcome by fairness or liveness (stalls are missing
  progress, which the bounded `leadsTo` properties check outside the
  mutation runs), and no remaining survivor performs an operation or reaches
  a step outside its stated contract on any one-worker variant. The earlier
  form of this claim (round 8) was wrong for m883 and m716, which had been
  judged on too few variants; both now die. Two-worker behaviour (the
  `forall` guards of `e2_done`, `s6_done`) is still judged with one worker
  only. Judgments of the other classes taken from earlier rounds used that
  round's variants and properties, so the kill rate is a lower bound.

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
- S6: a session resumed with `ok` that is absent again is marked stopped
  and counted as a failed attempt; after 3 failures it is reported (spec
  Appendix A S6), so a crash loop cannot keep S6 from finishing.
- Routing: RULE_REVIEW is the role's next action (no new decision starts
  first), as section 3.5 now says. Accuracy of Jev and the LLM, thresholds,
  and "Jev only on short facts" are outside the model.
- Task authority properties A1-A13 state the reference wrapper's rules as its
  comments document them; A3b and A6 follow the two rules section 3.2
  tightens (T1, T2), and the model's `defer`, `undefer` and `drop` were
  changed to match. `sr` (lifecycle) stands for the record id L1 stores
  with each STOP.
- Ghost variables (`act`, `gone`, `rc`, `op` in task; `by`, `tok` in routing;
  `received` in request; `lop`, `low`, `woke`, `chg`, `to4`, `de_done`,
  `ret_done` in lifecycle) are never read by a guard. `AUX_*` invariants are
  induction helpers, not spec properties.

## Status of the last round

The last round reviewed fairness on outcomes and swept every model's mutation
survivors with two questions: (a) does a justification excuse a wrong
outcome by fairness or liveness, (b) does the mutant perform an operation or
reach a step the spec forbids. It is complete; nothing from it remains open.

- routing: the ladder outcomes are environment inputs (`jscore`, `lans`,
  `rvw`) and every step's outcome is a property on the executed operation
  (`D_op_*`); fairness covers scheduling only. 91.4 % killed; the 38
  survivors are bound / init / equivalent.
- task: the operation contracts were completed (every operation, its
  precondition and its effect, plus `C_op_recorded`), and `C_release` now
  forbids anyone but the orchestrator, for a verified gone holder, to release
  a blocked task. check, induction, depth 10 and the full builtin mutation
  were re-run: 79.5 % killed; the 218 survivors are equivalent (58),
  ghost-only (27), init (31) and subset (102); none adds behaviour.
- request: `withdraw_accept` was added (bt-rcq.52: `Accepted -> Rejected`,
  counted as a rejection); `Q_accepted_final` became
  `Q_accepted_leaves_only_rejected`, and `terminal { st == Accepted }` was
  dropped (accepted is no longer terminal). check, depth 16, induction (all
  invariants, trans and ranked leadsTo proved) and the mutation were re-run;
  the conformance fixture was regenerated. 93.7 % killed; the 14 survivors
  stand (the 13 earlier ones, and the one named above).
- lifecycle: the resume outcome (`rok[w]`) and the handoff items (`items`) are
  environment state set by the never-fair `env_answers`; `s6_resume` and `e6`
  are fair as scheduling only. The sweep added `P_op_e1`, `P_op_roll_fresh`,
  `P_op_env_answers` and (round 9) `P_s6_reconciled`. check, induction and
  depth 32 pass. Only `trans` properties were added since the liveness runs
  (re-run on regenerated variants when `env_answers` was introduced), so the
  model's behaviour and the liveness results are unchanged; the variant
  copies in `results/variants/` predate the four new `trans` properties.
  Mutation after round 9: 89.9 % killed (899 of 1000 judged); the 101
  survivors are liveness-only (31, `fair` removals), ghost-only (29),
  env-subset (16), subset (10), equivalent (7), init-reachable (7) and
  allowed (1).

- lifecycle, pause and resume (bt-yjg): the phase `Paused`, the kind `KPause` and the
  operations `begin_pause` / `begin_resume` were added (the day machine's pause: E1-E4, E7,
  Paused; resume: S2-S6, S9, S10; `start` is also legal from Paused, which is a resume on
  another day). The workers use the away record, so `decide()` and the stop kinds are
  unchanged. check, induction (all invariants and `trans` properties proved, unbounded) and
  depth 32 (verified; the three new witnesses reachable) were re-run, and the main liveness
  run at depth 12 (`results/lifecycle-live-running-d12.txt`). The one-worker liveness
  variants in `results/variants/` were regenerated from the current model and re-run:
  `lifecycle-live-away-w1-d12.txt`, `lifecycle-live-off-w1-d14.txt` and
  `lifecycle-live-e3w-w2-d10.txt` (all verified, bounded). Mutation round 10
  (`results/mutation/round10-pause.txt`): the catalog was regenerated (1101 mutants) and the 214
  mutants of `begin_pause`, `begin_resume`, `e1`, `e3_complete`, `e4`, `e7`, `start` and
  `s6_done` were judged on the pause variants and the older variants: 205 killed, 9 survived,
  all classified (5 `fair` removals, 2 ghost writes of `chg`, 1 subset in `start`, 1
  equivalent `ret = false`). The mutants of the other actions keep their earlier judgments, so
  the 89.9 % figure above is not recomputed. The conformance fixture (depth 1) and the
  witness fixture were regenerated.

Known gaps of the mutation judgments (not open work of this round): the
lifecycle mutants were judged on one-worker variants only (the two-worker
variants were not run within the time budget), the liveness-only, ghost-only,
init-reachable and allowed survivors and most killed mutants keep judgments
from earlier rounds (on fewer variants, with that round's properties), so the
lifecycle kill rate is a lower bound.

## Defects

The defects found in the first review (D1-D6, T1, T2) are fixed in the spec
text, and the models now check them as passing properties:

| Fix (spec section) | Checked by |
|---|---|
| D1 E2 skips a worker that already got STOP <k> under this record instance (Appendix A E2) | `P_r14_no_repeat_stop`, `P_stop_instance`, `R_e2_skips_stopped` (lifecycle) |
| D2 R14 counts an empty wake-up only with equal input snapshots (1 R14) | `P_r14_no_empty_wake` (lifecycle) |
| D3 deferred = dated wait or human-held wait, never a wait on another task (3.2 Task) | `E8_deferred_dated`, `E2_defer_entry`, I8 (task) |
| D5 a resumed session absent again counts as a failed S6 attempt (Appendix A S6) | `P_s6_absent_again_counts`, `L_day_start` (lifecycle) |
| D6 RULE_REVIEW is the role's next action, also after a human gate answer (3.5) | `D_review_before_next`, `D_llm_then_review`, `D_human_then_review` (routing) |
| T1 a worker defers / undefers only a task it holds (3.2 Task) | `A3b_worker_scope`, `A3c_worker_undefer_own`, `A3c_handback_by_holder` (task) |
| T2 closing or dropping a user-feedback task records a recheck (3.2 Task, R15) | `A6_feedback_recheck` (task) |

Not modeled:

- **D4** (Appendix A preamble: while the trigger is off, a failed step is
  retried at the next day start). Step failures are not in the lifecycle
  model, so this rule is not checked.

Open readings (modeled one way; say so in the spec if the other is meant):

- **A6 and the user.** The model lets the user close their own user-feedback
  task without a recheck (the user is the source of the feedback). Section
  3.2 says "closing or dropping a task labeled user-feedback requires a
  recorded recheck" without naming the actor.
- **D3 and the undated usage wait.** The model drops the reference's
  undated usage defer (`until = false`): every defer is dated, a usage wait
  carrying the usage reset as its date. If baton keeps an undated usage
  wait, 3.2 should name it.
