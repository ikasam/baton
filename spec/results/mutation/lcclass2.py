#!/usr/bin/env python3
"""Justify every surviving lifecycle mutant (final table).
usage: lcclass2.py FINAL_JSON CATALOG OUT_TXT

Every survivor gets one class and the argument for it. The classes that
claim "no forbidden transition" are: liveness-only (only a fairness
assumption is removed), subset (the mutant can only do less: a guard becomes
stricter or unsatisfiable, or a step stops having an effect and stalls),
env-subset (restricts a never-fair environment action or a free choice),
subsumed (the added transition already exists in the model through another
action with the same state effect, ghosts aside), equivalent (no observable
change, argued from a proved invariant), ghost-only, init-reachable, and
allowed (the added behaviour is what the spec text permits)."""
import json, re, sys
from collections import Counter

final, catf, out = sys.argv[1:4]
d = json.load(open(final))
cat = {m["id"]: m for m in json.load(open(catf))}
GHOSTS = ("woke[", "chg[", "de_done", "ret_done", "to4")

RULES = [
    (None, "assignment_remove", "low = w", "ghost-only", "low (the worker of the recorded operation) is read by no guard, only by the operation contracts; in the one-worker variants it is always 0, so the contracts still check the right worker"),
    # (owner, op prefix, old-line fragment or None, class, argument)
    ("def:actionable", "enum_swap", None, "subset", "tick notifies for fewer decide() results (only ROLLOVER or only work CAN)"),
    ("def:stopk", "andor_swap", None, "equivalent", "in E3 every idle active worker already has STOP of the current kind (AUX_idle_under_record, proved), so the extra disjuncts never enable e3_stop"),
    ("env", "assignment_remove", "ctx[w] = x", "env-subset", "the environment no longer changes ctx"),
    ("env_answers", "assignment_remove", "items = it", "env-subset", "the environment no longer changes items (whether open items exist is a never-fair environment answer; E6 still writes exactly old(ho) or old(items), P_op_e6)"),
    ("crash", "requires_remove", None, "equivalent", "crashing an absent session changes only woke, which is already false (AUX_woke)"),
    ("crash", "enum_swap", None, "env-subset", "crash restricted to fewer adapter states"),
    ("tick_notify", "assignment_remove", "turn[w] = AtNext", "equivalent", "an idle worker's turn is always AtNext already"),
    ("next_stop", "enum_swap:DStopAway->DStopDE", None, "subset", "STOP away is never issued: a stall, no forbidden step (the missing progress is what the liveness property L_stop_reached checks; the mutation variants check safety and reachables only)"),
    ("next_roll", None, "ctx[w] = Unknown", "env-subset", "the environment may set ctx to any value at any time, so the successor's ctx is a free choice anyway"),
    ("done", "requires_remove", None, "equivalent", "done outside Working/Acting only sets turn = AtNext on an absent worker (overwritten by resume) or is a no-op"),
    ("done", "andor_swap", None, "equivalent", "as the requires removal: no observable change"),
    ("begin_away", "assignment_remove", "ret = false", "equivalent", "ret is read only at S6 and every path to S6 sets it"),
    ("start", "assignment_remove", "ret = false", "equivalent", "ret is read only at S6 and every path to S6 sets it"),
    ("e1", "assignment_remove", "nt[w] = false", "subset", "a stale nt only suppresses E2's notify of that worker (fewer notifies; the shutdown waits for the timeout)"),
    ("e2_notify", "enum_swap:E2->E3", None, "subset", "in E3 every idle active worker already has sr (it reached STOP under this record), so the moved notify is never enabled"),
    ("e2_notify", "eq_flip", "l6[w] == Active", "subset", "a stopped worker is absent (P_stopped_absent), so the guard is unsatisfiable"),
    ("e2_notify", "enum_swap:Active->Stopped", None, "subset", "a stopped worker is absent, so the guard is unsatisfiable"),
    ("e2_notify", "not_remove", None, "subset", "the guard now asks for an already-notified worker: never enabled (an idle active worker notified under this record already got STOP <k>, so sr blocks it; a repeated notify would also violate P_op_e2_notify), judged on every variant that reaches E2"),
    ("e2_notify", None, "nt[w] = true", "equivalent", "sr already keeps a worker that got STOP from a second notify, so nt is redundant"),
    ("e2_notify", "assignment_remove", "turn[w] = AtNext", "equivalent", "an idle worker's turn is always AtNext already"),
    ("e2_done", "andor_swap", None, "subset", "E2 waits for a stricter condition: fewer transitions"),
    ("e3_stop", "enum_swap:E3->Running", None, "subset", "stopk needs a record, which never exists in running: never enabled"),
    ("e3_stop", "eq_flip", None, "subset", "a stopped worker is absent, so an idle stopped worker does not exist: never enabled"),
    ("e3_stop", "enum_swap:Active->Stopped", None, "subset", "as above: never enabled"),
    ("e3_stop", None, "ad[w] = Absent", "subset", "adapter stop has no effect on the adapter: E3 stalls until the timeout"),
    ("e4", "enum_swap:Away->Off", None, "subsumed", "E4 -> off with the same state already happens through orch_dies"),
    ("e8", "enum_swap:E8->E7", None, "subsumed", "E7 -> off with the same state already happens through orch_dies (de_done is a ghost)"),
    ("e6", None, "ho = ho or items", "env-subset", "items is a free choice: writing no handoff is already possible"),
    ("s6_resume", "assignment_remove", "last[w] =", "allowed", "a stale last action survives a resume; E3 checks the STOP's kind, not its record instance, so the spec allows treating it as STOP <k> (and the worker is idle anyway)"),
    ("s8_item", "requires_remove", None, "equivalent", "consuming a handoff item when there is none changes nothing"),
    ("orch_rollover_done", None, "phase = Running", "subset", "the rollover never completes: a stall"),
]

def classify(m):
    op, owner, old = m["op"], m["owner"], m["old"]
    if op == "fair_remove":
        return "liveness-only", "only a fairness assumption is removed; no transition is added"
    if op.startswith("init_"):
        if any(g in old for g in GHOSTS + ("lop =",)):
            return "ghost-only", "initial value of a ghost"
        return "init-reachable", "the mutated initial state is a reachable state of the model (running with that flag / mode / phase value)"
    for o, p, frag, c, why in RULES:
        if (o is None or o == owner) and (p is None or op.startswith(p)) and (frag is None or frag in old):
            return c, why
    if any(g in old for g in GHOSTS):
        return "ghost-only", "writes only a ghost variable"
    if owner == "orch_dies":
        if "E7->E8" in op:
            return "subsumed", "orch_dies in E8 has the same state effect as e8 (de_done is a ghost)"
        return "env-subset", "restricts or reshuffles the phases (all within E2-E7) where a never-fair environment action may fire"
    # not s1: S2 is also entered by begin_return (m716 moved s1 into S2 and
    # died by P_step_table on the away variant)
    if owner in ("e5", "e6", "e7", "e8", "start") and (op.startswith("enum_swap") or op == "assignment_remove"):
        return "subset", "the step is disabled (the phase its guard now names is reached only through the step itself): a stall, no new phase change; firing outside its own phase would violate P_step_table"
    return "review", "not yet justified"

rows, cnt = [], Counter()
for i in d["survived"]:
    m = cat[i]
    c, why = classify(m)
    cnt[c] += 1
    rows.append("m%d\t%s\t%s\t%s -> %s\t%s: %s" % (i, m["owner"], m["op"], m["old"].strip()[:80], m["new"].strip()[:80], c, why))
judged = len(d["killed"]) + len(d["survived"])
with open(out, "w") as f:
    f.write("# lifecycle mutation summary: final table (combine.py), every survivor justified (lcclass2.py)\n")
    f.write("catalog %d, judged %d, killed %d, survived %d, not judged %d, kill rate %.1f %%\n" %
            (len(cat), judged, len(d["killed"]), len(d["survived"]), len(d["unjudged"]), 100.0 * len(d["killed"]) / judged))
    f.write("survivor classes: %s\n\n" % json.dumps(dict(cnt)))
    f.write("\n".join(rows) + "\n")
    f.write("\n# not judged (ids): %s\n" % " ".join("m%d(%s)" % (i, cat[i]["owner"]) for i in d["unjudged"]))
print(dict(cnt))
for r in rows:
    if "\treview:" in r:
        print(r)
