# baton

A zero-base rebuild of the orchestration that runs coding-agent sessions
(successor to the `herdr-tab-orchestration` skill in the skills repository).

The idea: an agent does not decide what to do next. A deterministic script
reads the current state and prints the one next step; the agent carries it
out and reports the result. Where a decision is unavoidable, the script
routes it to a fixed place (another deterministic rule, a fast yes/no
classifier, or a human gate) instead of leaving it to the agent.

The session runtime is pluggable: the core does not assume a particular
terminal multiplexer. Herdr is one runtime adapter among others.

Status: design phase. The design spec will live under `docs/design/`.

Japanese: [README-ja.md](README-ja.md)
