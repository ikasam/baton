#!/usr/bin/env python3
"""Final classes of the task.fsl survivors, from the output of explain.py.

usage: taskclass.py EXPLAIN_JSON EXPLAIN_TMPDIR OUT_TXT

explain.py leaves the semantic survivors as "review" with one `fslc diff`
summary per rebuilt candidate (the builtin catalog does not say which
occurrence of a token it mutated, so a line with several occurrences gives
several candidates). Here a candidate that `fslc verify` rejects cannot be the
survivor and is dropped; the class comes from the remaining candidates:
  equivalent  every remaining candidate: no_semantic_change
  subset      every remaining candidate only removes behaviour (or none)
  superset    some remaining candidate adds behaviour (must be argued)
"""
import json, os, subprocess, sys
from collections import Counter

ex, tmpd, out = sys.argv[1:4]
d = json.load(open(ex))

def verifies(fn):
    p = subprocess.run(["fslc", "verify", fn, "--depth", "10"], capture_output=True, text=True)
    t = p.stdout
    try:
        return json.loads(t[t.find("{"):t.rfind("}") + 1]).get("result") == "verified"
    except Exception:
        return False

WHY = {
    "init-reachable": "the mutated initial state is a reachable state, or sets a ghost / the informational confirm_asked",
    "ghost-only": "writes only a ghost (act, gone, rc, op) that no guard reads",
    "equivalent": "fslc diff: no semantic change (redundant guard or dead branch)",
    "subset": "fslc diff: behaviour removed only; no transition is added, so no safety property can fail",
}
rows, cnt = [], Counter()
for o in d:
    cls, note = o["cls"], ""
    if cls == "review":
        labs = o["info"] if isinstance(o["info"], list) else []
        keep = list(range(len(labs)))
        if any(set(v) - {"behavior_removed", "no_semantic_change"} for v in labs):
            keep = [k for k in keep if verifies(os.path.join(tmpd, "m%d_%d.fsl" % (o["index"], k)))]
            note = " (candidates that verify: %s of %d)" % (keep, len(labs))
        rem = set(x for k in keep for x in labs[k])
        if rem == {"no_semantic_change"}:
            cls = "equivalent"
        elif rem <= {"behavior_removed", "no_semantic_change"}:
            cls = "subset"
        else:
            cls = "superset"
    cnt[cls] += 1
    why = WHY.get(cls, "adds behaviour: see README")
    rows.append("%s\t%s\t%s\tL%s\t%s\t%s%s" % (cls, o["op"], o["target"], o["line"], o["text"], why, note))
with open(out, "w") as f:
    f.write("# task.fsl builtin mutation survivors, classified (spec/results/mutation/explain.py with fslc diff --depth 10, ghosts act,gone,rc,op; then spec/results/mutation/taskclass.py)\n")
    f.write("# classes: %s\n" % json.dumps(dict(cnt)))
    f.write("\n".join(rows) + "\n")
print(dict(cnt))
for r in rows:
    if r.startswith("superset"):
        print(r)
