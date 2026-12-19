#!/usr/bin/env python3
"""Derive lifecycle verification / mutation variants (different init states,
worker count, property subsets). usage: mkvariants.py OUTDIR
Each variant's init is a state reachable in spec/lifecycle.fsl (see the
comment written into each file)."""
import os, re, sys

# repo root = four levels up from spec/results/mutation/<this file>
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
SRC = os.path.join(ROOT, "spec", "lifecycle.fsl")
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
base = open(SRC).read()

def worker_block(ws):
    lines = []
    for idx, w in enumerate(ws):
        for k, v in w.items():
            lines.append("    %s[%d] = %s" % (k, idx, v))
    return "\n".join(lines)

def W(l6="Active", ad="Idle", turn="AtNext", last="LNone", can="false", held="false", ctx="Unknown",
      nt="false", tries="0", done6="false", woke="false", chg="false", sr="false", rok="true"):
    return dict(l6=l6, ad=ad, turn=turn, last=last, can=can, held=held, ctx=ctx, nt=nt, tries=tries,
                done6=done6, woke=woke, chg=chg, sr=sr, rok=rok)

def init_block(comment, g, ws):
    body = "\n".join("    %s = %s" % kv for kv in g.items())
    return "  init {\n    // %s\n%s\n%s\n  }" % (comment, body, worker_block(ws))

G_RUN = dict(phase="Running", rde="false", raw="false", mode="KNone", ret="false", trig="true", coll="true",
             flag="Prohibited", rpend="false", ho="false", to4="false", de_done="false", ret_done="false", lop="ONone", low="0", items="false")
INITS = {
    "run": ("variant init: running, workers idle (= the main model's init)", G_RUN, [W(), W()]),
    "e3w": ("variant init: E3 of a day end, the worker still working (begin_day_end, e1, e2_done)",
            dict(G_RUN, phase="E3", rde="true", mode="KDayEnd"),
            [W(ad="Working", turn="Acting", last="LCan", chg="true"), W(ad="Working", turn="Acting", last="LCan", chg="true")]),
    "e5": ("variant init: E5 of a day end, workers stopped by E3",
           dict(G_RUN, phase="E5", rde="true", mode="KDayEnd"),
           [W(l6="Stopped", ad="Absent", last="LStopDE", nt="true", sr="true")] * 2),
    "off": ("variant init: off after a day end (E1-E8 completed); worker 0 was reported by the previous day start after three failed resumes and stayed stopped (stale tries / done6 until S2)",
            dict(G_RUN, phase="Off", rde="true", mode="KDayEnd", trig="false", coll="false", rpend="true", ho="true", de_done="true"),
            [W(l6="Stopped", ad="Absent", last="LStopDE", nt="true", tries="3", done6="true"),
             W(l6="Stopped", ad="Absent", last="LStopDE", nt="true", sr="true")]),
    "s6": ("variant init: S6 of a day start after an E3 timeout; the worker left by E4 has died since, in the middle of an action",
           dict(G_RUN, phase="S6", mode="KDayEnd", trig="false", coll="false", rpend="true", ho="true", to4="true", de_done="true"),
           [W(ad="Absent", turn="Acting", last="LCan", nt="true", chg="true"), W(l6="Stopped", ad="Absent", last="LStopDE", nt="true", chg="true")]),
    "away": ("variant init: away, workers stopped by E3",
             dict(G_RUN, phase="Away", raw="true", mode="KAway"),
             [W(l6="Stopped", ad="Absent", last="LStopAway", nt="true", sr="true")] * 2),
    "e2": ("variant init: E2 of a day end, workers idle and not yet notified (begin_day_end, e1)",
           dict(G_RUN, phase="E2", rde="true", mode="KDayEnd"),
           [W(chg="true"), W(chg="true")]),
    # round 10 (bt-yjg): the pause and the resume
    "e3p": ("variant init: E3 of a pause, the workers still working (begin_pause, e1, e2_done)",
            dict(G_RUN, phase="E3", raw="true", mode="KPause"),
            [W(ad="Working", turn="Acting", last="LCan", chg="true"), W(ad="Working", turn="Acting", last="LCan", chg="true")]),
    "pse": ("variant init: E7 of a pause, the workers stopped by E3",
            dict(G_RUN, phase="E7", raw="true", mode="KPause"),
            [W(l6="Stopped", ad="Absent", last="LStopAway", nt="true", sr="true")] * 2),
    "pau": ("variant init: paused (E1-E4 and E7 completed), the workers stopped, trigger and collector off",
            dict(G_RUN, phase="Paused", raw="true", mode="KPause", trig="false", coll="false"),
            [W(l6="Stopped", ad="Absent", last="LStopAway", nt="true", sr="true")] * 2),
    "s6b": ("variant init: S6 of a day start, both workers stopped by E3",
            dict(G_RUN, phase="S6", mode="KDayEnd", trig="false", coll="false", de_done="true"),
            [W(l6="Stopped", ad="Absent", last="LStopDE", nt="true", chg="true")] * 2),
}

def make(name, workers, drop_kinds, keep_reach, extra_drop=()):
    s = base
    i = s.index("  init {")
    j = s.index("\n  }\n", i) + 4
    comment, g, ws = INITS[name]
    s = s[:i] + init_block(comment, g, ws[:workers]) + s[j:]
    if workers == 1:
        s = s.replace("type W = 0..1", "type W = 0..0")
    lines = []
    pat = re.compile(r"^\s*(invariant|trans|leadsTo|reachable)\s+([A-Za-z0-9_]+)")
    for ln in s.split("\n"):
        m = pat.match(ln)
        if m:
            kind, pname = m.group(1), m.group(2)
            drop = (kind in drop_kinds) or pname.startswith("X_") or pname in extra_drop
            if kind == "reachable" and keep_reach is not None:
                drop = pname not in keep_reach
            if drop:
                assert ln.rstrip().endswith("}"), pname
                continue
        lines.append(ln)
    fn = os.path.join(out, "lc-%s-w%d%s.fsl" % (name, workers, "" if "leadsTo" in drop_kinds else "-live"))
    open(fn, "w").write("\n".join(lines))
    print("wrote", fn)

def unreached(resfile):
    import json
    t = open(resfile).read()
    d = json.loads(t[t.find("{"):t.rfind("}") + 1])
    return [u["name"] for u in d.get("unreached", [])]

if __name__ == "__main__":
    if len(sys.argv) > 2 and sys.argv[2] == "prune":
        # mkvariants.py OUTDIR prune NAME WORKERS RESULTFILE
        name, workers, res = sys.argv[3], int(sys.argv[4]), sys.argv[5]
        make(name, workers, ("leadsTo",), None, extra_drop=tuple(unreached(res)))
    else:
        for name in INITS:
            for workers in (1, 2):
                make(name, workers, ("leadsTo",), None)
                make(name, workers, (), None)
