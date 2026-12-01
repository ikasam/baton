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
- `src/runtime/` runtime adapter port, the send protocol, resume spec; `herdr/` is the first adapter
- `spec/` formal models and replay-conformance fixtures; `test/`; `docs/design/`

Locations are explicit: `--beads-dir` / `BATON_BEADS_DIR` for the task store, `--state-dir` /
`BATON_HOME` (default `$HOME/.local/state/baton`) for logs.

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
