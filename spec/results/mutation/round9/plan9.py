"""Round 9 plan: re-judge every round-8 survivor classified subset, env-subset
or equivalent (plus m716, m883 of the review) on EVERY one-worker variant
whose rebuilt baseline covers the mutated action (for a definition: covers an
action that reads it). Writes S.<variant>.ids into the results directory.
usage: plan9.py SUMMARY_TXT RESULTS_DIR"""
import json, os, re, sys
summ, rd = sys.argv[1:3]
B = ".scratch/fsl-opus/mut/"
cat = {m["id"]: m for m in json.load(open("spec/results/mutation/round8/catalog5.json"))}
ids = set()
for ln in open(summ):
    m = re.match(r"m(\d+)\t[^\t]*\t[^\t]*\t[^\t]*\t(subset|env-subset|equivalent):", ln)
    if m:
        ids.add(int(m.group(1)))
ids |= {716, 883}
READERS = {"def:actionable": {"tick_notify"}, "def:stopk": {"e3_stop"}, "def:dec": {"next_can", "next_wait", "next_stop", "next_roll", "tick_notify"},
           "def:anyRec": {"tick_notify", "next_can"}, "def:allStopped": {"e3_complete"}}
V = ["run-w1-d6", "run-w1-d8", "e3w-w1-d8", "e5-w1-d8", "off-w1-d8", "s6-w1-d8", "away-w1-d8"]
os.makedirs(rd, exist_ok=True)
tot = 0
for v in V:
    cov = set(json.load(open(B + "lcv/%s.meta.json" % v))["covered"])
    sel = [i for i in sorted(ids) if (cat[i]["owner"] in cov) or (READERS.get(cat[i]["owner"], set()) & cov)]
    open(os.path.join(rd, "S.%s.ids" % v), "w").write("\n".join(map(str, sel)) + "\n")
    print(v, len(sel)); tot += len(sel)
print("mutants", len(ids), "runs", tot)
none = [i for i in ids if not any(cat[i]["owner"] in set(json.load(open(B + "lcv/%s.meta.json" % v))["covered"]) or READERS.get(cat[i]["owner"], set()) & set(json.load(open(B + "lcv/%s.meta.json" % v))["covered"]) for v in V)]
print("covered by no variant:", [(i, cat[i]["owner"]) for i in none])
