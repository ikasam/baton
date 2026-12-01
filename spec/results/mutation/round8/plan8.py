"""Round 8 plan: ids per stage-P variant.
Re-judged: every mutant of the changed actions (s6_resume, e6, env,
env_answers), the two new init mutants, and every round-7 survivor that is not
a fair removal or a ghost write (so that its judgment uses the current
properties). A mutant goes to each P variant whose baseline covers its owner
(definitions: all P variants; init: run-w1-d6 only)."""
import json, os, sys
B = ".scratch/fsl-opus/mut/"
cat5 = json.load(open(B + "catalog5.json"))
cat4 = {m["id"]: m for m in json.load(open("spec/results/mutation/round6/catalog4.json"))}
r7 = json.load(open("spec/results/mutation/round7/merged-final.json"))
sig = lambda m: (m["owner"], m["op"], m["old"].strip(), m["new"].strip())
by5 = {sig(m): m["id"] for m in cat5}
GH = ("woke[", "chg[", "de_done", "ret_done", "to4", "low = w")
ids = set(m["id"] for m in cat5 if m["owner"] in ("s6_resume", "e6", "env", "env_answers"))
ids |= {34, 35}
prev = []
for i in r7["survived"]:
    m = cat4[i]
    if m["op"] == "fair_remove" or any(g in m["old"] for g in GH) or m["op"].startswith("init_"):
        continue
    s = sig(m)
    if s in by5:
        prev.append(by5[s])
ids |= set(prev)
print("re-judge", len(ids), "of which previous survivors", len(prev))
V = ["run-w1-d6", "e5-w1-d8", "off-w1-d8", "s6-w1-d8", "away-w1-d8"]
cov = {v: set(json.load(open(B + "lcv/%s.meta.json" % v))["covered"]) for v in V}
byid = {m["id"]: m for m in cat5}
tot = 0
for v in V:
    sel = []
    for i in sorted(ids):
        o = byid[i]["owner"]
        # one primary variant per owner (two for s6_resume / env / env_answers),
        # to stay inside the time and load budget
        PRIMARY = {"s6_resume": ("off-w1-d8", "s6-w1-d8"), "env": ("run-w1-d6", "s6-w1-d8"),
                   "env_answers": ("run-w1-d6", "s6-w1-d8"), "e6": ("e5-w1-d8",), "e5": ("e5-w1-d8",),
                   "e7": ("e5-w1-d8",), "e8": ("e5-w1-d8",), "orch_dies": ("e5-w1-d8",),
                   "start": ("off-w1-d8",), "s1": ("off-w1-d8",), "s2": ("off-w1-d8",),
                   "s6_done": ("s6-w1-d8",), "s6_reconcile": ("s6-w1-d8",), "s8_item": ("s6-w1-d8",),
                   "begin_return": ("away-w1-d8",), "begin_away": ("run-w1-d6",)}
        if o == "init":
            ok = v == "run-w1-d6"
        elif o in PRIMARY:
            ok = v in PRIMARY[o]
        else:
            ok = v == "run-w1-d6" and (o.startswith("def:") or o in cov[v])
        if ok:
            sel.append(i)
    open(B + "lcres8/P.%s.ids" % v, "w").write("\n".join(map(str, sel)) + "\n")
    print(v, len(sel)); tot += len(sel)
print("runs", tot)
missing = [i for i in ids if not any(byid[i]["owner"] in cov[v] or byid[i]["owner"].startswith("def:") for v in V) and byid[i]["owner"] != "init"]
print("not covered by any P variant:", [(i, byid[i]["owner"]) for i in missing])
