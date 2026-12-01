# baton

A zero-base rebuild of the orchestration that runs coding-agent sessions (successor to the
`herdr-tab-orchestration` skill in the skills repository).

The idea: an agent does not decide what to do next. A deterministic script reads the current state
and prints the one next step; the agent carries it out and reports the result. Where a decision is
unavoidable, the script routes it to a fixed place (another deterministic rule, a fast yes/no
classifier, or a human gate) instead of leaving it to the agent.

The session runtime is pluggable: the core does not assume a particular terminal multiplexer. Herdr
is one runtime adapter among others.

Status: design phase. The design spec lives under `docs/design/`; child 1 (core, task store, action
log, `next`/`done`) is implemented.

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
- `src/cli/` the `baton` entry point (`next`, `done`, `task start|unblock`, `tick`, `audit`,
  `report`)
- `src/request/` request lifecycle, store and RECEIVE; `src/telemetry/` L7 reader; `src/report/`
- `src/runtime/` runtime adapter port, the send protocol, resume spec; `herdr/` is the first adapter
- `spec/` formal models and replay-conformance fixtures; `test/`; `docs/design/`

Locations are explicit: `--beads-dir` / `BATON_BEADS_DIR` for the task store, `--state-dir` /
`BATON_HOME` (default `$HOME/.local/state/baton`) for logs.

## tick and audit

`baton tick` is script only (no LLM). For every worker session it works out what `next` would
return. It notifies a session only when that is actionable (not `WAIT`/`STOP`) and the session is
`idle`, once per pending decision, and records a `delivery` event in the action log. It records
stall origins (`stall` events, requirement R6) and then runs the audit from its cursor. It needs a
runtime adapter for `notify`/`state`; a build without one refuses to run `tick`.

`baton audit` reads each session's Claude Code transcript from a cursor (`audit-cursor.json`) and
appends to `audit.jsonl` in the state dir: human turns (a user turn that is neither a harness
insertion nor matched by text hash to a delivery record) and state-changing commands that match no
issued action (R10a). It detects only; it blocks nothing. `src/report/metrics.ts` holds the pure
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

`baton next --as orchestrator --session <name>` issues `RECEIVE` for the first human turn (from
`audit.jsonl`) that no action references, once per turn, also while an `away` / `day_end` stop is
active (for the orchestrator `RECEIVE` precedes the stop, so the user's `return` can be received;
the worker order is unchanged). The agent classifies the turn and reports
`baton done <id> --result <token>`: `new_request --criteria <text> --due <RFC 3339 with zone>`
creates the request (inline, no file; `--file <json>` still works); `away` / `day_end` write the
lifecycle record (which holds several independent stop reasons: `away` is added beside `quota`, and
refused while `day_end` is active) and `return` removes only `away`; `answer:<gate>` /
`comment:<task>` only record a reference; `other` is recorded (`receive_other`) and listed as a
`PENDING ASK` line in every orchestrator `next` until a later reference or
`baton other-handled
<turn> --session <name>` resolves it (the gate template and the rule store /
Jev steps arrive with child 6). `due` must be RFC 3339 with an explicit zone. Every token is
recorded in L1 (`receive_class`).

`baton report --state-dir <dir> [--beads-dir <dir>] [--telemetry <file>] [--supplied <json>]
[--l3-events <json>]`
prints R1-R16 as `{id, requirement, value, evidence}` (JSON, then a short table). It is not a judge:
it prints values and evidence, the evaluator decides. Anything unobserved or not supplied is
`unknown` (never a pass). R2, R3 and R15 need the user-authored L3 events themselves (`--l3-events`:
a JSON array of `{id, at, kind, task, request?}` from the evaluator or a `bd` export); a boolean
claim (`l3UserEventsObserved` in `--supplied`) is rejected. Invalid `--supplied` values, request
tasks that were not read, a store that disagrees with the L1 `RECEIVE new_request` events, and
partial telemetry all give `unknown`. R12 is `n/a` only while `<state-dir>/policy.json` says
`{"orchestrator_midday_rollover":"prohibited"}` (absent file: `unknown`). `--telemetry` reads the
file a local OpenTelemetry collector wrote (L7; example configuration in
`src/telemetry/otelcol.example.yaml`; no collector is started by baton).

## Runtime port

`src/runtime/port.ts` is the only thing the core knows about a runtime: `create`, `send`, `state`,
`resume`, `stop`, `notify`, with closed result sets (`delivered | busy_timeout |
dialog | gone`) and
states (`absent | starting | idle | working | dialog | exited | unknown`). Nothing under `src/core`,
`src/store`, `src/log` or `src/cli` imports a concrete adapter.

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
