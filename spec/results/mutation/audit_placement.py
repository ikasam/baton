#!/usr/bin/env python3
"""Find the judgments of earlier runs whose mutation the old matcher applied
to a line outside the mutant's owner (Codex finding: whole-file occurrence
rank). usage: audit_placement.py CATALOG BASE MERGED VARIANT_DIR OUT_JSON
BASE is the lifecycle.fsl the catalog was generated from; VARIANT_DIR holds
the variant files of that run (<variant>.fsl)."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from genmut import region_lines

catf, basef, mergedf, vdir, outf = sys.argv[1:6]
cat = {m["id"]: m for m in json.load(open(catf))}
base = open(basef).read().split("\n")
merged = json.load(open(mergedf))
wrong, checked = [], 0
cache = {}
for mid, per in merged["detail"].items():
    m = cat[int(mid)]
    assert base[m["line"]] == m["old"], (mid, "catalog does not match base")
    for variant in per:
        fn = os.path.join(vdir, variant + ".fsl")
        if fn not in cache:
            vl = open(fn).read().split("\n")
            own = {i: o for i, k, o in region_lines(vl)}
            cache[fn] = (vl, own, "variant init: running" in "\n".join(vl))
        vl, own, is_run = cache[fn]
        old = m["old"]
        rank = sum(1 for x in base[:m["line"]] if x == old)
        hits = [j for j, x in enumerate(vl) if x == old]
        if m["op"].startswith("init_"):
            if not is_run:
                continue
            hits = [j for j in hits if own.get(j) == "init"]
            rank = 0 if hits else None
        if rank is None or rank >= len(hits):
            continue
        checked += 1
        j = hits[rank]
        if own.get(j) != m["owner"]:
            wrong.append({"id": int(mid), "variant": variant, "owner": m["owner"], "op": m["op"],
                          "old": old.strip(), "applied_in": own.get(j), "status": per[variant][0]})
json.dump(wrong, open(outf, "w"), indent=1)
print("placements checked", checked, "misplaced", len(wrong))
from collections import Counter
print(Counter((w["variant"], w["status"]) for w in wrong))
