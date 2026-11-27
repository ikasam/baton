# baton formal models (FSL)

Japanese: [README-ja.md](README-ja.md). The models encode the state machines of
[docs/design/spec.md](../docs/design/spec.md) (section 3.1, 3.2, 3.3, 4 and
Appendix A). Per section 4, a design change is a change to these models plus
their verification results; the prose follows the models.

## Pinned checker

`fslc 4.12.0` (verifier fslc-rust 4.12.0, solver Z3 4.16.0.0). Check with
`fslc version`. Upgrade only by an explicit task.

## Files

| File | Models | Spec |
|---|---|---|
| `task.fsl` | task transitions, port of the current `status_rules.fsl` (I1-I10, I5 unused) | 3.2 Task |
| `lifecycle.fsl` | orchestrator day start / day end / away / return with 2 worker sessions, stop record, `decide()`, notify, adapter stop, rollover | 3.1, 3.2, 3.3, Appendix A |
| `request.fsl` | request lifecycle (states only) | 3.2 Request |
| `results/` | raw command output (exact command on the first line of each file) | |
| `results/lifecycle-mutation-variant.fsl` | derived from `lifecycle.fsl` for the mutation run (see Known limits) | |

One file per model; nothing had to be split or merged.

## How to run (from the repo root)

```
fslc check spec/task.fsl
fslc verify spec/task.fsl --depth 10
fslc verify spec/task.fsl --engine induction          # unbounded proof
fslc mutate spec/task.fsl --depth 10 --max-mutants 2000

fslc check spec/request.fsl
fslc verify spec/request.fsl --depth 12
fslc verify spec/request.fsl --engine induction --depth 12
fslc mutate spec/request.fsl --depth 12 --max-mutants 2000

fslc check spec/lifecycle.fsl
fslc verify spec/lifecycle.fsl --depth 34             # about 2 minutes; bounded, includes the reachability witnesses
fslc verify spec/lifecycle.fsl --engine induction --depth 10 \
  --exclude-property R_i_day_end_then_running --exclude-property R_i_away_state \
  --exclude-property R_i_away_return_running --exclude-property R_i_e3_timeout_e4 \
  --exclude-property R_i_timeout_then_off --exclude-property R_i_stop_reached \
  --exclude-property R_i_worker_rollover --exclude-property R_g_rollover_when_allowed \
  --exclude-property R_e3_absent_worker_waits                # unbounded proof of all invariants
fslc mutate spec/results/lifecycle-mutation-variant.fsl --depth 9 --max-mutants 120
```

The variant is `lifecycle.fsl` with `type W = 0..0` (one worker) and the
`R_i_day_end_then_running` line deleted (see Known limits):
`sed -e '/R_i_day_end_then_running/d' -e '/R_i_away_return_running/d' -e '/R_i_timeout_then_off/d' -e 's/type W = 0..1/type W = 0..0/' spec/lifecycle.fsl`.

## Properties, spec sections and results

Result key: **proved** = unbounded induction proof; **bounded** = no violation
within the stated depth (BMC); **witnessed** = reachable at step N.
Raw files: `results/<model>-<command>.txt`.

### task.fsl

| Property | Spec | Result |
|---|---|---|
| I1 hooked / in_progress has an agent assignee | 3.2 Task | proved (induction), bounded depth 10 |
| I2 a task of the user is open, blocked or deferred | 3.2 Task | proved, bounded 10 |
| I3 needs-reply means held by the user (open / blocked / deferred) | 3.2 Task | proved, bounded 10 |
| I4 an open blocker keeps the task blocked | 3.2 Task | proved, bounded 10 |
| I6 open is held by nobody or the user | 3.2 Task | proved, bounded 10 |
| I7 closed is not needs-reply | 3.2 Task | proved, bounded 10 |
| I8 deferred task of the user has a date | 3.2 Task | proved, bounded 10 |
| I9 only a deferred task is snoozed | 3.2 Task | proved, bounded 10 |
| I10 a remembered holder only with a parked / woken task nobody holds | 3.2 Task | proved, bounded 10 |
| AUX_wake_to_agent (helper: remembered holder is an agent) | none | proved; added only so induction closes |
| reachability R_confirm_asked, R_feedback_closed, R_unblock_window, R_user_blocked, R_user_snoozed, R_user_unblock_window | 3.2 Task | witnessed (steps 2-3) |

### lifecycle.fsl

| Property | Spec | Result |
|---|---|---|
| (a) `P_a_stopped_absent`, `P_a_mark_confirmed`: stopped in L6 only after the adapter confirmed absent | Appendix A E3, E4 | proved; bounded 34 |
| (b) `P_b_resume_stopped`: S6 resumes only stopped sessions | Appendix A S6 | proved; bounded 34 |
| (c) `P_c_running_no_record`: running implies no stop record | Appendix A S2 | proved; bounded 34 |
| (d) `P_d_tick_can_only`: tick never notifies a worker whose decide() is WAIT or STOP; `P_d_notify_idle`: notify only to idle workers | 3.1 tick, notify; E2 | proved; bounded 34 |
| (e) `P_e_away_skips_e5`, `P_e_away_state`: away mode never runs E5-E8 and ends in `away`; `P_e_return_path`, `P_e_return_no_s1_s7`: return = S2..S6 then running | Appendix A away / return | proved; bounded 34 |
| (f) `P_f_stop_bounded`: a worker reaches STOP k within 2 of its own steps after the record is set | Appendix A E2 | proved; bounded 34 (safety only, see limits) |
| (g) `P_g_no_midday_rollover`, `P_g_rollover_no_record`: no `rolling_over` while the flag is prohibited | 3.2 Orchestrator | proved; bounded 34 |
| (h) `P_h_roll_no_can`: worker rollover never with a CAN action, a record, or without reason 1 or 2 | 3.2 Worker session | proved; bounded 34 |
| `P_trig`: trigger enabled while running, disabled at E8 | Appendix A S9, E7 | proved; bounded 34 |
| (i) `R_i_day_end_then_running` (normal day end, then day start, all workers active) | Appendix A | witnessed (see results) |
| (i) `R_i_away_state`, `R_i_away_return_running` | Appendix A away / return | witnessed |
| (i) `R_i_e3_timeout_e4`, `R_i_timeout_then_off` (E3 timeout, E4, E5-E8, off) | Appendix A E3, E4 | witnessed |
| `R_i_stop_reached`, `R_i_worker_rollover`, `R_g_rollover_when_allowed` (rollover possible when the flag is allowed) | 3.2 | witnessed |
| `R_e3_absent_worker_waits` (a worker already absent before STOP k stalls E3 until the timeout) | Appendix A E3 | witnessed; see spec defects |

`AUX_*` invariants (trigger / record by phase, retries, lag) are helpers for
the induction proof, not spec properties.

### request.fsl

| Property | Spec | Result |
|---|---|---|
| `Q_due_kept`, `Q_crit_kept`, `Q_replan_keeps_due`: rejected -> planned keeps the original due and criteria | 3.2 Request | proved; bounded 12 |
| `Q_terminal_from_awaiting`: accepted / rejected only from awaiting_acceptance | 3.2 Request | proved; bounded 12 |
| `Q_edges`: only the edges of the spec exist; created only by `receive` | 3.2 Request | proved; bounded 12 |
| `Q_wh_counted`: every entry into waiting_human is counted (R3) | 3.2 Request | proved; bounded 12 |
| reachability: accepted, rejected, reject then replan, waiting then working, reject-replan-accept | 3.2 Request | witnessed |

## Mutation results

| Model | Command | Mutants judged | Killed | Kill rate |
|---|---|---|---|---|
| `request.fsl` | `mutate --depth 12 --max-mutants 2000` | 235 (all) | 217 | 92.3 % |
| `task.fsl` | `mutate --depth 10 --max-mutants 2000` | 711 (all) | 267 | 37.6 % |
| `lifecycle.fsl` (variant) | `mutate --depth 9 --max-mutants 120` | 120 of 1966 | 56 | 46.7 % |

Reading the numbers:

- `request.fsl`: the 18 survivors are bound-only mutants (type ranges, counter
  caps) and equivalent ones (initial values, a redundant `prev` write).
- `task.fsl`: I1-I10 are state-shape invariants. The survivors are mostly
  mutations of who may act and of preconditions (`close`, `drop`, `start`,
  `release`, `takeback`, `undefer`, `wake`, ...) that keep every state inside
  I1-I10. The reference model has the same profile. Catching them needs
  transition-level properties (actor permissions), which the spec does not
  state; this is open.
- `lifecycle.fsl`: the low rate is not a measure of the properties. The cap
  keeps the first 120 mutants in source order (1846 dropped), and that prefix
  is dominated by init values, `env`, `crash` and the many equivalent
  `orch_dies` phase swaps (the guard is an `or` over six phases). The
  mutants of the E and S step actions were not sampled. Run the mutation in
  shards (`--from`) or with a larger cap and more time to cover them. Before the
  property (d) fix, a mutant of `dec()` could not be killed by (d); after it
  the ghost reads the raw inputs.

## Known limits and abstractions

- Bounds: 2 workers (N = 2), BMC depth 34 for lifecycle, 12 for request; the
  invariants are additionally proved by induction (unbounded within the model).
  Request: one request, counters capped at 2.
- The task store is reduced to per-worker inputs `can`, `held`, `ctx` that
  change at any time. Adapter state is Absent / Idle / Working (no `starting`,
  `dialog`, `exited`, `unknown`). Worker session states are Active / Stopped;
  `resuming`, `rollover_requested`, `retiring`, `retired` are not separate
  states: a rollover restarts the slot with fresh context.
- Worker `decide()` order assumed: stop record, CAN action, rollover reason 2,
  reason 1, else WAIT. The spec does not say that the record outranks a CAN
  action; E2 implies it.
- `lifecycle.fsl` starts in the running steady state (init) so witnesses stay
  short; the day start from `off` is exercised after the first day end. The
  flag `orchestrator_midday_rollover` may take either value (`set_flag`); the
  property is conditional on `prohibited`. Spacing / daily limits of R12 are not
  modeled.
- Timeouts (E3, 30 min) and adapter failures (stop, resume x3) are
  nondeterministic choices; no wall-clock time.
- Property (f) is bounded safety (at most 2 own steps), not liveness or
  fairness. `bad_*` ghosts for (b), (d notify_idle), (a mark) repeat their own
  guard, so they detect removal of the guard, not a wrong guard; (d tick) and
  (h) are computed from raw inputs, independent of `decide()`.
- `request.fsl`: `due` / `crit` are never written after `receive`, so those
  invariants hold by construction; they matter as mutation targets (a faulty
  `replan`). Intervention counting stays in `baton audit`.
- The lifecycle induction run excludes the reachability properties (covered by
  the depth-34 run).
- Lifecycle mutation: the full model (2 workers, depth 34) takes about 100 s per
  verification, too slow for mutation. The mutation run uses the variant (one
  worker, depth 9, three deep reachability properties removed) and the cap of 120 mutants
  (fslc takes the first 200 in source order, so mutants in the later actions
  are not sampled). Mutants that need two workers (for example the `forall` in
  E2) are not covered.
- Survivors of `request.fsl` are bound-only mutations (type ranges, counter
  caps) and equivalent mutants (initial values, redundant `prev` writes).

## Spec defects and ambiguities found

1. **"CAN" is defined two ways (3.1 vs 3.2, R6, R11).** 3.1: a CAN action is
   any action `decide()` returns other than WAIT or STOP, so ROLLOVER and
   RETIRE are CAN. 3.2 step 1 says "a CAN action exists -> never roll over" and
   step 3 returns ROLLOVER when there is "no CAN action", which is circular
   under the 3.1 definition. The model uses "work CAN action" (not ROLLOVER)
   in the predicate, and lets `tick` notify for CAN or ROLLOVER. Suggested fix:
   define "work CAN action" = any action except WAIT, STOP, ROLLOVER, RETIRE and
   use it in 3.2 step 1/3, R6 and R11(1); say that `tick` also notifies for
   ROLLOVER and RETIRE.
2. **Day end entered from away (3.2 orchestrator, Appendix A E1 / S2).**
   `away -> day_end` is allowed, E1 creates a record of kind `day_end` while the
   `away` record is still active, and S2 releases one "preceding" record. If
   records are rows, two records exist and S2 releases only one; the model
   hides this with a single record variable. Suggested fix: E1 replaces any
   existing lifecycle record (or S2 releases all records).
3. **E3 stalls on a worker that is already absent (Appendix A E3).** E3 handles
   only workers whose last action is `STOP <k>` and whose state is `idle`. A
   worker whose session died before reaching `STOP <k>` is never marked
   `stopped`, so the day end waits the full 30 minutes and then goes to E4.
   Witness: `R_e3_absent_worker_waits` (step 5 in
   `results/lifecycle-verify-depth34.txt`). Suggested fix: E3 also marks
   `stopped` any worker whose adapter state is `absent` (the confirmation E3
   needs already holds).
4. **Priority of the stop record over a CAN action is implicit (3.2, E2).** E2
   says the record makes `decide()` return `STOP <k>`, and R11 excludes
   `day_end` / `away` from the owner's "STOP with a CAN action" count, but the
   decide() order in 3.2 lists neither. The model puts the record first.
   Suggested fix: add "0. a lifecycle stop record exists -> `STOP <k>`" to the
   3.2 predicate.

No property of the three models failed. Defects 1-4 are ambiguities found while
modeling, not counterexamples to the stated properties.
