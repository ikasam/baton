# baton pilot runbook (bt-rcq.9)

The pilot is spec §6 steps 3 and 4: baton drives ONE real worker on baton's own tasks (label
`baton`), the current orchestrator dispatches everything else, and an independent evaluator
(codex-audit, O6) accepts L1–L6 as records. Observation starts at that acceptance (no backfill). L7
(the OTel collector) is not part of the pilot (the pilot exception in spec §6 step 4; O8 starts the
collector at S9, and without a configured collector S9 records `not_configured`). Accepting L7 and
the collector is a cutover item of bt-rcq.10, together with the trigger form (O5). No collector is
started in the pilot. Sweep and patrol alerts on pilot tasks are accepted as noise (O7); only
their number is recorded.

Everything below the line "Live steps" changes the user's machine or the live task database, so it
runs only after the user has answered the gate (one gate for the whole list, with this runbook).
Everything above it is done and verified without touching anything live.

## Prepared and verified (no live change)

- `dispatch-policy.json` `scopeLabel`: baton dispatches only tasks that carry the label; any other
  task is out of range for `next`, `baton dispatch`, tick and notify (README, "Dispatch, notify and
  throttle"). Tests: `test/dispatch_scope_test.ts`.
- `scripts/release.ts`: builds a tag outside the repository (`git archive` + `deno compile`),
  switches the release in use, rolls back. Tests: `test/release_test.ts`. Rehearsed against a
  sandbox clone and root (install, switch, run through `bin/baton`).
- The rehearsal commands, with any sandbox root `R` and a git directory `G` holding the tag `T`:

```
deno run --allow-read --allow-write=R --allow-run=git,tar,deno scripts/release.ts install T --root R --repo G
deno run --allow-read --allow-write=R --allow-run=git,tar,deno scripts/release.ts switch T --root R
R/bin/baton day status --state-dir <a throwaway dir>
```

## What the gate asks the user (each is a live change)

1. **A tag** on `main` (the orchestrator creates and pushes it; baton's self-hosting rule: the
   running baton is a pinned release, never the worktree being edited).
2. **An install root** outside every repository (suggested `$HOME/.local/share/baton`) and that
   `<root>/bin` is put on the PATH of the orchestrator and worker sessions (a profile or launcher
   change).
3. **The live state directory** (`$HOME/.local/state/baton`, created by the first run) and the
   policy file in it (below).
4. **The label `baton` on the pilot tasks** in the live task database (a write to tasks the current
   sweeps also see; they stay in normal states, I1–I10).
5. **One real worker**, started by baton through Herdr on a pilot task (a real session, real model
   usage).
6. **A new orchestrator session name for each day** in the launcher (bt-rcq.7): baton's day start
   begins at the first `next` of a session that has not run the day-end step; reusing yesterday's
   name keeps returning `STOP day_end`.

The gate states, for each: what it changes, how to undo it (below), and the recommendation.

## Live steps (after the gate)

1. Install: `release.ts install <tag>` then `release.ts switch <tag>` with the root of item 2. Check
   `release.ts status` and `<root>/bin/baton day status --state-dir <state dir>`. The second pilot
   release is the tag `pilot-2` (commit `2f7505e`, gate bt-8lm).
2. Policy file `<state dir>/dispatch-policy.json`:
   `{"scopeLabel":"baton","maxWorkers":1,"cwd":"<the baton checkout the worker works in>","workspace":"baton","userActors":["<the user's bd actor names>"],"containerEpics":["bt-2sh"]}`.
   `containerEpics` names the pilot's bin EPIC `bt-2sh` (tasks only, no worker holds it). Without it
   every EPIC is limited to 3 dispatches over its whole life. Add it to the live file
   **before** switching to a build with the lifetime limit, or dispatch under `bt-2sh` stops.
   `maxWorkers: 1` is the pilot's one worker; without `scopeLabel` baton would dispatch every task.
   `workspace` is the Herdr workspace label a new worker is created in (the orchestrator runs in
   another one, so without it the worker would start beside the orchestrator). Exactly one workspace
   must carry that label, or the worker is not created.
3. Label the pilot tasks: `bd label add <task> baton` in the live DB (or the equivalent subcommand
   of the status wrapper if the raw command is refused). Start with one. The label must be on each
   task itself: a child does not inherit it from its epic, and a PLAN creates its children without
   inherited labels, so every child in a plan file of a pilot EPIC needs `"labels":["baton"]`;
   otherwise those children stay out of range and the pilot waits with no visible cause.
4. Start the orchestrator with a new session name: `baton next --as orchestrator --session <name>
   --beads-dir <live db>`; do what it prints. A self-registered orchestrator has no adapter handle, so
   tick cannot wake it: the launcher runs `next` itself (open item, bt-rcq.10).
5. Run `baton tick --beads-dir <live db> --claude-dir <claude config dir>` by hand (O5: no cron during
   the pilot), for example whenever a worker is idle or the orchestrator waits.
6. The `DISPATCH` that `next` prints creates the one worker (`baton dispatch <task> --to w-1 --create
   ...`). The worker runs `baton next --as worker --session w-1` and follows what it prints.
7. Day end: follow the printed `baton day e1..e8` steps; the next day starts with a new name (item 6).
8. Daily, on bt-rcq.9: the number of sweep/patrol alerts on label-`baton` tasks (O7), anything that
   needed a human, and `baton report` output.

## Operating rules from the first acceptance (bt-rcq.55)

The independent acceptance of the real dispatch of bt-yjg found gaps in L1–L5. Code fixes are
separate PRs (L1 started lines, L2 unclassified evidence, L4 orchestrator pane); these gaps are
operation, and the rules below close them. Records already written are not rewritten.

- **L5 usage (the sample was 36 min old; the limit is 15 min).** baton does not collect usage by
  itself (it would call a script outside baton), and an unknown reading never throttles or blocks
  dispatch (spec §1, kept). So every `baton next --as orchestrator`, every `baton next --as
  worker` of a session that may print a DISPATCH, and every `baton tick` is run right after a
  fresh collect: `<usage_gate.ts> --json | baton usage collect --file /dev/stdin --state-dir
  <state dir>`. The same wrapper runs for a cron or hand-run tick. If the collect exits 1 the old
  `usage.json` goes stale and reads `unknown`: write that on the task, never a guessed figure.
  Acceptance reads `unknown` in L5 as a gap, so a dispatch without a fresh collect is not
  accepted evidence.
- **L3 request attribution (R3 / R15).** Name the user's bd actors for every run: put
  `"userActors":["<the user's bd actor names>"]` in `dispatch-policy.json`. A pilot task made by
  hand has no `request_ref`, so a user event on it stays unmatched in R3. After each dispatch
  window, run `baton report --beads-dir <live db> --since <observation start>`; for every user
  event listed unmatched, run `baton event-disposed <journal-id> <request id | none> --session
  <name>` and say what it was (a gate answer, a comment). `none` attributes nothing, so a count is
  never lowered by it. Give the request id when the task came from a request.
- **L4 orchestrator state.** Start the orchestrator inside Herdr so `HERDR_PANE_ID` is in its
  environment; `next --as orchestrator` then records the pane's state (read only; the orchestrator
  stays unwakeable by baton, step 4). Outside Herdr the record stays `not_read`. A `tick` run by
  that same orchestrator session reads the same pane.
- **L4 worker state.** Workers run the installed release, never `src/cli/main.ts`. An installed
  release prints `<root>/bin/baton` by its absolute path (in the bootstrap prompt and every
  printed line), so the worker does not depend on PATH. A worker that ran the source with a narrow
  `--allow-run` (no `herdr`) recorded its own state as `unknown` (bt-2sh.6); if a reading is
  `unknown`, its `reason` says why.
- **L1 / L2.** Run printed lines as printed, with no wrapper: a `baton dispatch` call writes its
  `started` line first and a WORK's `started` line is written by `baton done`, so these need no
  rule once the fix PRs are in the installed tag. A tool use the classifier cannot read is listed
  by program in `audit.jsonl` (`what`); judge those in the acceptance, do not hide them.
- **When the previous orchestrator has ended.** An orchestrator that ended without the day end
  (step 7) keeps a `working` record, and its open stall keeps growing in R6. The next day start
  takes its work over but closes neither. Run `baton next --as orchestrator` once as the current
  orchestrator, then `baton session retire <old session> --beads-dir <live db>`: the current one
  adopts its work, the record becomes `retired` and the stall is closed. The time it already lasted
  stays in R6; a report with `--since` after the close leaves it out.

## Watch during the pilot (not exercised for real before)

- The real Herdr `stop` (RETIRE) and the real retrospective hook process spawn (the hook is
  `policy.json` `retrospective_hook`, an absolute path; fakes were used so far).
- `gh pr view` and its 10 s / 20 s limits on the real network (EPIC close).
- A worker whose adapter session exits unexpectedly (L6 `stuck` after 3 failed stops).
- Any `unknown` in `baton report` is not a pass: write down which record is missing.

## Acceptance and the start of observation

The evaluator (codex-audit) is given the state directory records L1–L6 (the action log, the session
registry and the others named in spec §3.1) and the output of `baton report --state-dir <state dir>
--beads-dir <live db> --container-epic bt-2sh --beads-events <bd events export file>` (the pilot's bin EPIC; R11 (3) lists it as left out,
unless a worker ever held it), and writes the acceptance
as a comment on bt-rcq.9. It is not written by the worker that built baton. When it says the records
are acceptable, the time of that comment is the observation start; it is recorded as one line on
bt-rcq.9 (`observation start: <RFC3339>`), and bt-rcq.9 is closed. If it names gaps, they become
tasks, the pilot goes on, and the evaluator is asked again.

## Roll back

- A bad release: `release.ts rollback --root <root>` (the previous tag is current again).
- Stop baton dispatching: set `scopeLabel` to a label no task carries, or remove the label from
  the pilot tasks; stop the worker; the current orchestration keeps working as before (it is frozen,
  not retired).
- A pilot task baton holds: release it with the current tooling (`bd` status/assignee), as for any
  stuck task.
