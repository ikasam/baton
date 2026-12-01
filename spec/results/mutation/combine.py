#!/usr/bin/env python3
"""Plan and combine lifecycle mutation judgments across catalogs.

usage: combine.py plan  OUTDIR   -> per-variant id files (catalog3 ids) to re-judge
       combine.py merge OUT_JSON -> final judgment per catalog3 mutant
       combine.py merge4 OUT_JSON / merge8 OUT_JSON -> final table over
                                   catalog4 (round 7) / catalog5 (rounds 8-9;
                                   final: round9/merged-final.json)

A mutant is identified across catalogs by (owner, op, old, new). The final
judgment of a mutant is the newest valid one: the re-judgment of this round,
else the rerun of the changed actions (catalog-rerun), else the first run
(catalog). Judgments the placement audit found misplaced are discarded."""
import json, os, sys
H = os.path.dirname(os.path.abspath(__file__))
S = os.path.join(H, "round3")

def sig(m):
    return (m["owner"], m["op"], m["old"].strip(), m["new"].strip())

def load(p):
    return json.load(open(p))

cat3 = load(os.path.join(S, "catalog3.json"))
cat1 = {m["id"]: m for m in load(os.path.join(H, "catalog.json"))}
cat2 = {m["id"]: m for m in load(os.path.join(H, "catalog-rerun.json"))}
mis1 = {(w["id"], w["variant"]) for w in load(os.path.join(H, "misplaced-first-run.json"))}
mis2 = {(w["id"], w["variant"]) for w in load(os.path.join(H, "misplaced-rerun.json"))}
m1 = load(os.path.join(H, "merged.json"))["detail"]
m2 = load(os.path.join(H, "merged-rerun.json"))["detail"]
MAP = {"run-w1-d8": None, "e3w-w1-d8": {"e2_done", "e2_notify", "e3_mark", "e3_stop", "e3_complete", "e3_timeout", "e4", "done", "next_stop", "orch_dies", "crash", "def:stopk", "def:allStopped"},
       "e5-w1-d8": {"e5", "e6", "e7", "e8", "start", "s1", "s2", "orch_dies"},
       "off-w1-d8": {"start", "s1", "s2", "s3", "s4", "s5", "s6_resume", "s6_done", "s6_reconcile"},
       "s6-w1-d8": {"s6_resume", "s6_done", "s6_reconcile", "s7", "s8_item", "s8_done", "s9", "s10", "tick_notify", "next_can", "next_wait", "next_roll", "done"},
       "away-w1-d8": {"begin_return", "begin_day_end", "s2", "s3", "s4", "s5", "s6_resume", "s6_done", "e1", "e2_notify", "e2_done", "e3_complete", "e5"}}

def valid(detail, cat, mis):
    out = {}
    for mid, per in detail.items():
        m = cat[int(mid)]
        keep = {v: s for v, s in per.items() if (int(mid), v) not in mis}
        if keep:
            out[sig(m)] = keep
    return out

if sys.argv[1] == "plan":
    v1, v2 = valid(m1, cat1, mis1), valid(m2, cat2, mis2)
    redo = set()
    misig = {sig(cat1[i]) for i, _ in mis1} | {sig(cat2[i]) for i, _ in mis2}
    for m in cat3:
        s = sig(m)
        if s in misig or m["owner"] == "s6_reconcile":
            redo.add(m["id"])
        elif s not in v1 and s not in v2 and not m["op"].startswith("init_"):
            redo.add(m["id"])   # never judged (e.g. formerly unplaceable)
    os.makedirs(sys.argv[2], exist_ok=True)
    for v, owners in MAP.items():
        ids = [m["id"] for m in cat3 if m["id"] in redo and (owners is None or m["owner"] in owners)]
        open(os.path.join(sys.argv[2], "J.%s.ids" % v), "w").write("\n".join(map(str, ids)) + "\n")
        print(v, len(ids))
    print("re-judge", len(redo))
elif sys.argv[1] == "merge":
    v1, v2 = valid(m1, cat1, mis1), valid(m2, cat2, mis2)
    m3 = load(os.path.join(S, "merged.json"))["detail"]
    v3 = {sig(next(x for x in cat3 if x["id"] == int(k))): v for k, v in m3.items()}
    def rnd(name):
        p = os.path.join(H, name, "merged.json")
        if not os.path.exists(p):
            return {}
        return {sig(next(x for x in cat3 if x["id"] == int(k))): v for k, v in load(p)["detail"].items()}
    v4, v5 = rnd("round4"), rnd("round5")
    final, src = {}, {}
    for m in cat3:
        s = sig(m)
        for name, table in (("round 5", v5), ("round 4", v4), ("round 3", v3), ("rerun", v2), ("first run", v1)):
            if s in table:
                final[m["id"]] = table[s]; src[m["id"]] = name
                break
    killed = [i for i, per in final.items() if any(x[0] == "killed" for x in per.values())]
    surv = [i for i in final if i not in killed]
    unj = [m["id"] for m in cat3 if m["id"] not in final]
    json.dump({"killed": killed, "survived": surv, "unjudged": unj,
               "detail": {str(k): v for k, v in final.items()}, "source": {str(k): v for k, v in src.items()}},
              open(sys.argv[2], "w"))
    from collections import Counter
    print("catalog", len(cat3), "judged", len(final), "killed", len(killed), "survived", len(surv),
          "unjudged", len(unj), "kill rate %.1f %%" % (100.0 * len(killed) / len(final)))
    print(Counter(src.values()))


def merge4(out):
    """Final table over catalog4 (the model with the operation ghost lop/low)."""
    cat4 = load(os.path.join(H, "round6", "catalog4.json"))
    v1, v2 = valid(m1, cat1, mis1), valid(m2, cat2, mis2)
    by3 = {x["id"]: x for x in cat3}
    def rnd(name, cat_by_id):
        p = os.path.join(H, name, "merged.json")
        return {sig(cat_by_id[int(k)]): v for k, v in load(p)["detail"].items()} if os.path.exists(p) else {}
    v3, v4, v5 = rnd("round3", by3), rnd("round4", by3), rnd("round5", by3)
    v6 = rnd("round6", {x["id"]: x for x in cat4})
    v7 = rnd("round7", {x["id"]: x for x in cat4})
    final, src = {}, {}
    for m in cat4:
        s = sig(m)
        for name, table in (("round 7", v7), ("round 6", v6), ("round 5", v5), ("round 4", v4), ("round 3", v3), ("rerun", v2), ("first run", v1)):
            if s in table:
                final[m["id"]] = table[s]; src[m["id"]] = name
                break
    killed = [i for i, per in final.items() if any(x[0] == "killed" for x in per.values())]
    surv = [i for i in final if i not in killed]
    unj = [m["id"] for m in cat4 if m["id"] not in final]
    json.dump({"killed": killed, "survived": surv, "unjudged": unj,
               "detail": {str(k): v for k, v in final.items()}, "source": {str(k): v for k, v in src.items()}}, open(out, "w"))
    from collections import Counter
    print("catalog", len(cat4), "judged", len(final), "killed", len(killed), "survived", len(surv),
          "unjudged", len(unj), "kill rate %.1f %%" % (100.0 * len(killed) / len(final)))
    print(Counter(src.values()))

def merge8(out):
    """Final table over catalog5 (the model with env_answers / rok / items):
    round 8 re-judged every mutant of the changed actions and every earlier
    survivor that is not a fair removal or a ghost write; the other mutants
    keep their newest earlier judgment (matched by signature)."""
    cat5 = load(os.path.join(H, "round8", "catalog5.json"))
    cat4 = {x["id"]: x for x in load(os.path.join(H, "round6", "catalog4.json"))}
    by3 = {x["id"]: x for x in cat3}
    v1, v2 = valid(m1, cat1, mis1), valid(m2, cat2, mis2)
    def rnd(name, cat_by_id):
        p = os.path.join(H, name, "merged.json")
        return {sig(cat_by_id[int(k)]): v for k, v in load(p)["detail"].items()} if os.path.exists(p) else {}
    v3, v4, v5 = rnd("round3", by3), rnd("round4", by3), rnd("round5", by3)
    v6, v7 = rnd("round6", cat4), rnd("round7", cat4)
    v8 = rnd("round8", {x["id"]: x for x in cat5})
    # round 9 re-judged the survivors classed subset / env-subset / equivalent
    # on every one-worker variant that reaches the mutated action
    v9 = rnd("round9", {x["id"]: x for x in cat5})
    final, src = {}, {}
    for m in cat5:
        s = sig(m)
        for name, table in (("round 9", v9), ("round 8", v8), ("round 7", v7), ("round 6", v6), ("round 5", v5), ("round 4", v4), ("round 3", v3), ("rerun", v2), ("first run", v1)):
            if s in table:
                final[m["id"]] = dict(table[s]); src[m["id"]] = name
                break
    killed = [i for i, per in final.items() if any(x[0] == "killed" for x in per.values())]
    surv = [i for i in final if i not in killed]
    unj = [m["id"] for m in cat5 if m["id"] not in final]
    json.dump({"killed": killed, "survived": surv, "unjudged": unj,
               "detail": {str(k): v for k, v in final.items()}, "source": {str(k): v for k, v in src.items()}}, open(out, "w"))
    from collections import Counter
    print("catalog", len(cat5), "judged", len(final), "killed", len(killed), "survived", len(surv),
          "unjudged", len(unj), "kill rate %.1f %%" % (100.0 * len(killed) / len(final)))
    print(Counter(src.values()))

if sys.argv[1] == "merge4":
    merge4(sys.argv[2])
if sys.argv[1] == "merge8":
    merge8(sys.argv[2])
