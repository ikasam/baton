#!/usr/bin/env python3
"""Classify lifecycle mutation survivors by rule; write the summary file.
usage: lcclass.py MERGED_JSON CATALOG OUT_TXT"""
import json, re, sys, collections

merged, catf, out = sys.argv[1:4]
manual_cat = sys.argv[4] if len(sys.argv) > 4 else None  # catalog the MANUAL ids refer to
d = json.load(open(merged))
cat = {m["id"]: m for m in json.load(open(catf))}
GHOST = ("woke[", "chg[", "astop[", "de_done", "ret_done", "to4")
STEP_OWNERS = {"done", "next_can", "next_wait", "next_stop", "next_roll", "e1", "e2_notify", "e2_done", "e3_mark",
               "e3_stop", "e3_complete", "e4", "e5", "e6", "e7", "e8", "start", "s1", "s2", "s3", "s4", "s5",
               "s6_resume", "s6_reconcile", "s6_done", "s7", "s8_item", "s8_done", "s9", "s10", "orch_rollover_done"}
MANUAL = {
    67: "liveness-only: tick notifies only for ROLLOVER (subset of notifies); L_r6_woken",
    71: "liveness-only: tick notifies only for work CAN (subset of notifies); L_r6_woken",
    76: "shared-def: stopk() was also read by P_adapter_stop; that property is now written from raw variables",
    77: "shared-def: as m76",
    93: "env-subset: ctx never changes (subset of environment behaviour)",
    101: "equivalent: crash of an absent session changes nothing observable",
    104: "env-subset: crash restricted to some adapter states",
    348: "equivalent: ret is only read at S6, and every path to S6 sets it",
    569: "equivalent: as m348",
    502: "masked: E4 -> off is also the orchestrator-death edge (orch_dies) in P_phase_edges",
    529: "env-subset: the handoff gets no items (items is a free choice)",
    530: "env-subset: as m529",
    663: "liveness-only: a failed resume marks Active; reconcile undoes it, S6 loops",
    666: "gap (minor): a resumed session starts Working without a notify; no property states the resumed adapter state",
    719: "subset: s6_done waits longer",
    162: "equivalent: an idle worker's turn is always AtNext already",
    748: "equivalent: s8_item without ho changes nothing",
    189: "now killed: P_last_recorded (added after the run)",
    190: "now killed: P_last_recorded", 191: "now killed: P_last_recorded", 192: "now killed: P_last_recorded",
    193: "now killed: P_last_recorded", 194: "now killed: P_last_recorded",
    11: "now killed: P_handoff_region (added after the run)",
}
for k in (671, 672, 673, 674, 675, 676):
    MANUAL[k] = "related to D1: a stale last action survives a resume; only matters under a later record of the same kind"
for k in (677,):
    MANUAL[k] = "ghost-only"

EXTRA_OWNER_NOTES = {
    "e2_notify": {"assignment_remove": "equivalent or ghost: with sr a stopped worker cannot be notified twice, so nt is redundant; turn/woke/chg are ghosts or already AtNext"},
}

def _sig(m):
    return (m["owner"], m["op"], m["old"].strip(), m["new"].strip())

MANUAL_BY_SIG = None
if manual_cat:
    mc = {m["id"]: m for m in json.load(open(manual_cat))}
    MANUAL_BY_SIG = {_sig(mc[k]): v for k, v in MANUAL.items() if k in mc}

def classify(m):
    i = m["id"]
    if MANUAL_BY_SIG is not None:
        if _sig(m) in MANUAL_BY_SIG:
            return MANUAL_BY_SIG[_sig(m)]
        if m["owner"] in EXTRA_OWNER_NOTES and m["op"] in EXTRA_OWNER_NOTES[m["owner"]]:
            return EXTRA_OWNER_NOTES[m["owner"]][m["op"]]
    elif i in MANUAL:
        return MANUAL[i]
    op, owner, old, new = m["op"], m["owner"], m["old"], m["new"]
    if op.startswith("init_"):
        return "init-reachable: the mutated initial state is reachable in the model (or sets a ghost)"
    if op == "fair_remove":
        return "liveness-only: leadsTo properties are not in the lifecycle mutation oracle"
    if any(g in old for g in GHOST):
        return "ghost-only"
    if owner == "orch_dies":
        return "env-subset: restricts where a never-fair environment action may happen"
    if owner in ("s9", "s10", "orch_rollover_done", "s8_item") and op in ("assignment_remove", "bool_flip", "enum_swap"):
        return "liveness-only or depth: the step stalls / is reached only beyond the variant depth"
    if owner in STEP_OWNERS:
        return "liveness-only: the step becomes disabled or stalls (deadlock is not a mutation oracle)"
    return "review"

surv = d["survived"]
cnt = collections.Counter()
lines = []
for i in surv:
    m = cat[i]
    c = classify(m)
    cnt[c.split(":")[0]] += 1
    lines.append("m%d\t%s\t%s\t%s -> %s\t%s" % (i, m["owner"], m["op"], m["old"].strip()[:80], m["new"].strip()[:80], c))
judged = len(d["killed"]) + len(surv)
with open(out, "w") as f:
    f.write("# lifecycle mutation summary (external catalog, staged variants; see spec/README.md)\n")
    f.write("catalog %d, judged %d, killed %d, survived %d, not judged %d, kill rate %.1f %%\n" %
            (len(cat), judged, len(d["killed"]), len(surv), len(d["unjudged"]), 100.0 * len(d["killed"]) / judged))
    f.write("survivor classes: %s\n\n" % json.dumps(dict(cnt)))
    f.write("\n".join(lines) + "\n")
    f.write("\n# not judged (ids): %s\n" % " ".join("m%d(%s)" % (i, cat[i]["owner"]) for i in d["unjudged"]))
print(dict(cnt))
