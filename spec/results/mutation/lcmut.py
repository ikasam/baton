#!/usr/bin/env python3
"""Lifecycle mutation driver.

usage: lcmut.py probe            build + prune variants, time baselines
       lcmut.py stage NAME [IDS] run the catalog (or the ids in file IDS) on
                                  the variants of stage NAME in parallel
       lcmut.py report           merge results into results JSON + text
"""
import json, os, subprocess, sys, time, glob
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
# repo root = three levels up from spec/results/mutation/
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
os.chdir(ROOT)
VD = ".scratch/fsl-opus/mut/lcv"
RD = os.environ.get("LCRES", ".scratch/fsl-opus/mut/lcres")
CAT = os.environ.get("LCCAT", ".scratch/fsl-opus/mut/catalog.json")
PY = sys.executable
# (init name, workers, depth)
VARIANTS = [("run", 1, 6), ("run", 1, 8), ("e3w", 1, 8), ("e5", 1, 8), ("off", 1, 8), ("s6", 1, 8),
            ("away", 1, 8), ("e2", 2, 6), ("s6b", 2, 6), ("run", 2, 6),
            # round 10 (bt-yjg): the pause (E3, E7) and the resume (from Paused)
            ("e3p", 1, 8), ("pse", 1, 6), ("pau", 1, 10)]
STAGES = {"A": [("run", 1, 8)], "B": [v for v in VARIANTS if v[1] == 1 and v[0] != "run"],
          "C": [("e2", 2, 6), ("s6b", 2, 6)], "A2": [("run", 1, 8)], "R": [("run", 1, 8), ("e3w", 1, 8), ("s6", 1, 8), ("away", 1, 8)],
          "J": [v for v in VARIANTS if v[1] == 1 and v[2] == 8], "K": [v for v in VARIANTS if v[1] == 1 and v[2] == 8], "L": [("off", 1, 8), ("s6", 1, 8)],
          "M": [v for v in VARIANTS if v[1] == 1 and v != ("run", 1, 6)], "N": [("run", 1, 6)], "O": [v for v in VARIANTS if v[1] == 1 and v != ("run", 1, 8)],
          "P": [("run", 1, 6), ("e5", 1, 8), ("off", 1, 8), ("s6", 1, 8), ("away", 1, 8)],
          # round 9: every one-worker variant (cheap ones first)
          # round 10: the changed and new actions only (ids file), on the pause variants and run
          "T": [("pse", 1, 6), ("e3p", 1, 8), ("pau", 1, 10), ("run", 1, 8)],
          "U": [("e5", 1, 8), ("off", 1, 8), ("away", 1, 8), ("s6", 1, 8)],
          "S": [("away", 1, 8), ("s6", 1, 8), ("off", 1, 8), ("e5", 1, 8), ("run", 1, 6), ("run", 1, 8), ("e3w", 1, 8)]}
JOBS = int(os.environ.get("LCJOBS", "2"))  # load limit: at most 2 fslc processes at once
SHARD = 25

def vname(v):
    return "%s-w%d-d%d" % v

def sh(args):
    t0 = time.time()
    p = subprocess.run(args, capture_output=True, text=True)
    return p, time.time() - t0

def load(txt):
    return json.loads(txt[txt.find("{"):txt.rfind("}") + 1])

def probe(only=None):
    os.makedirs(VD, exist_ok=True)
    for v in VARIANTS:
        if only and vname(v) not in only:
            continue
        name, w, d = v
        tmp = os.path.join(VD, "tmp")
        os.makedirs(tmp, exist_ok=True)
        sh([PY, os.path.join(HERE, "mkvariants.py"), tmp])
        src = os.path.join(tmp, "lc-%s-w%d.fsl" % (name, w))
        p, dt = sh(["fslc", "verify", src, "--depth", str(d)])
        d0 = load(p.stdout)
        unreached = [u["name"] for u in d0.get("unreached", [])]
        res = os.path.join(VD, vname(v) + ".probe.json")
        open(res, "w").write(p.stdout)
        sh([PY, os.path.join(HERE, "mkvariants.py"), tmp, "prune", name, str(w), res])
        os.replace(os.path.join(tmp, "lc-%s-w%d.fsl" % (name, w)), os.path.join(VD, vname(v) + ".fsl"))
        p2, dt2 = sh(["fslc", "verify", os.path.join(VD, vname(v) + ".fsl"), "--depth", str(d)])
        d2 = load(p2.stdout)
        cov = [k for k, x in d2.get("action_coverage", {}).items() if x is True]
        print(vname(v), "probe %.1fs" % dt, "pruned", len(unreached), "baseline", d2["result"], "%.1fs" % dt2,
              "reach kept", len(d2.get("reachables", {})), "actions covered", len(cov))
        json.dump({"variant": vname(v), "baseline": d2["result"], "seconds": dt2, "covered": cov,
                   "reachables": list(d2.get("reachables", {}).keys()), "pruned": unreached},
                  open(os.path.join(VD, vname(v) + ".meta.json"), "w"))

def run_shard(job):
    v, shard_file, out = job
    name, w, d = v
    p, dt = sh(["fslc", "mutate", os.path.join(VD, vname(v) + ".fsl"), "--depth", str(d),
                "--max-mutants", "0", "--from", shard_file])
    open(out, "w").write(p.stdout + ("\n# stderr\n" + p.stderr if p.stderr else ""))
    return out, dt

def stage(sname, ids_file=None):
    os.makedirs(RD, exist_ok=True)
    jobs = []
    for v in STAGES[sname]:
        jl = os.path.join(RD, "%s.%s.jsonl" % (sname, vname(v)))
        args = [PY, os.path.join(HERE, "genmut.py"), "apply", CAT, os.path.join(VD, vname(v) + ".fsl"), jl]
        if ids_file == "per-variant":
            args.append(os.path.join(RD, "%s.%s.ids" % (sname, vname(v))))
        elif ids_file:
            args.append(ids_file)
        p, _ = sh(args)
        print(p.stdout.strip(), p.stderr.strip())
        lines = open(jl).read().splitlines()
        for k in range(0, len(lines), SHARD):
            sf = "%s.%04d" % (jl, k)
            if not os.path.exists(sf + ".out.json"): open(sf, "w").write("\n".join(lines[k:k + SHARD]) + "\n")
            o = sf + ".out.json"
            try:
                if '"mutants"' in open(o).read():
                    continue  # already judged
            except OSError:
                pass
            jobs.append((v, sf, o))
    t0 = time.time()
    with ThreadPoolExecutor(JOBS) as ex:
        for out, dt in ex.map(run_shard, jobs):
            pass
    print("stage", sname, "jobs", len(jobs), "wall %.0fs" % (time.time() - t0))

# Stage B is sampled: each survivor of stage A goes only to the variants whose
# start state reaches its action within the variant depth (owner -> variants).
OWNER_VARIANTS = {
    "e3w-w1-d8": {"e2_done", "e2_notify", "e3_mark", "e3_stop", "e3_complete", "e3_timeout", "e4", "done", "next_stop", "orch_dies", "crash", "def:stopk", "def:allStopped"},
    "e5-w1-d8": {"e5", "e6", "e7", "e8", "start", "s1", "s2", "orch_dies"},
    "off-w1-d8": {"start", "s1", "s2", "s3", "s4", "s5", "s6_resume", "s6_done", "s6_reconcile"},
    "s6-w1-d8": {"s6_resume", "s6_done", "s6_reconcile", "s7", "s8_item", "s8_done", "s9", "s10", "tick_notify", "next_can", "next_wait", "next_roll", "done"},
    "away-w1-d8": {"begin_return", "begin_day_end", "s2", "s3", "s4", "s5", "s6_resume", "s6_done", "e1", "e2_notify", "e2_done", "e3_complete", "e5"},
    "e2-w2-d6": {"e2_done", "e2_notify", "def:allStopped", "e3_complete"},
    "s6b-w2-d6": {"s6_done", "s6_resume"},
}

def write_ids(sname):
    cat = {m["id"]: m for m in json.load(open(CAT))}
    surv = [int(x) for x in open(os.path.join(RD, "survivors.ids")).read().split()]
    for v in STAGES[sname]:
        owners = OWNER_VARIANTS[vname(v)]
        ids = [i for i in surv if cat[i]["owner"] in owners]
        open(os.path.join(RD, "%s.%s.ids" % (sname, vname(v))), "w").write(chr(10).join(map(str, ids)) + chr(10))
        print(vname(v), len(ids))

def collect():
    """mutant id -> {variant: (status, killed_by)}"""
    res = {}
    for out in sorted(glob.glob(os.path.join(RD, "*.jsonl.*.out.json"))):
        sf = out[:-len(".out.json")]
        labels = [json.loads(l)["label"] for l in open(sf).read().splitlines() if l.strip()]
        variant = os.path.basename(sf).split(".")[1]
        try:
            d = load(open(out).read())
        except Exception:
            print("unreadable", out); continue
        ext = [m for m in d.get("mutants", []) if m.get("source") == "external"]
        for m in ext:
            ln = m.get("line")
            lab = labels[ln - 1]
            mid = int(lab.split()[0][1:])
            res.setdefault(mid, {})[variant] = (m["status"], m.get("killed_by"), m.get("invalid"))
    return res

def report():
    cat = {m["id"]: m for m in json.load(open(CAT))}
    res = collect()
    killed, surv, invalid, unjudged = [], [], [], []
    for mid, m in cat.items():
        r = res.get(mid)
        if not r:
            unjudged.append(mid); continue
        sts = [x[0] for x in r.values()]
        if "killed" in sts:
            killed.append(mid)
        elif all(s == "invalid" for s in sts):
            invalid.append(mid)
        else:
            surv.append(mid)
    print("catalog", len(cat), "judged", len(killed) + len(surv), "killed", len(killed), "survived", len(surv),
          "invalid", len(invalid), "unjudged", len(unjudged))
    json.dump({"killed": killed, "survived": surv, "invalid": invalid, "unjudged": unjudged,
               "detail": {str(k): v for k, v in res.items()}}, open(os.path.join(RD, "merged.json"), "w"))
    open(os.path.join(RD, "survivors.ids"), "w").write("\n".join(str(x) for x in surv + unjudged) + "\n")
    from collections import Counter
    by = Counter(); byk = Counter()
    for mid in killed + surv:
        by[cat[mid]["owner"]] += 1
    for mid in killed:
        byk[cat[mid]["owner"]] += 1
    for o in sorted(by):
        print("  %-20s %3d judged %3d killed" % (o, by[o], byk[o]))
    for mid in surv:
        m = cat[mid]
        print("SURV m%d %s %s | %s -> %s" % (mid, m["owner"], m["op"], m["old"].strip()[:90], m["new"].strip()[:90]))
    for mid in invalid:
        m = cat[mid]
        print("INVALID m%d %s %s | %s" % (mid, m["owner"], m["op"], json.dumps(list(res[mid].values()))[:200]))

if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "probe":
        probe(sys.argv[2:] or None)
    elif cmd == "stage":
        stage(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None)
    elif cmd == "ids":
        write_ids(sys.argv[2])
    elif cmd == "report":
        report()
