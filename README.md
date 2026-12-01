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
- `src/cli/` the `baton` entry point (`next`, `done`, `task start|unblock`)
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

Japanese: [README-ja.md](README-ja.md)
