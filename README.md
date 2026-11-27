# herdr-conductor

A zero-base rebuild of the agent orchestration that runs coding-agent
sessions in Herdr tabs (successor to the `herdr-tab-orchestration` skill in
the skills repository).

The idea: an agent does not decide what to do next. A deterministic script
reads the current state and prints the one next step; the agent carries it
out and reports the result. Where a decision is unavoidable, the script
routes it to a fixed place (another deterministic rule, a fast yes/no
classifier, or a human gate) instead of leaving it to the agent.

Status: design phase. The design spec will live under `docs/design/`.

Japanese: [README-ja.md](README-ja.md)
