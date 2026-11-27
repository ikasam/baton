#!/usr/bin/env python3
"""List surviving mutants with the source line. usage: surv.py MUTATE_OUT SPEC [--all]"""
import json, sys, collections

t = open(sys.argv[1]).read()
d = json.loads(t[t.find("{"):t.rfind("}") + 1])
src = open(sys.argv[2]).read().split("\n")
show_all = "--all" in sys.argv
by_action = collections.defaultdict(lambda: [0, 0])
cur = None
# map line -> enclosing action/def/init name
owner = {}
import re
for i, ln in enumerate(src, 1):
    m = re.match(r"\s*(fair\s+)?action\s+(\w+)", ln) or re.match(r"\s*def\s+(\w+)", ln) or re.match(r"\s*(init)\s*\{", ln)
    if m:
        cur = m.group(m.lastindex)
    if re.match(r"\s*(invariant|trans|leadsTo|reachable|terminal)\b", ln):
        cur = "props"
    owner[i] = cur
for m in d["mutants"]:
    loc = m.get("loc") or {}
    line = loc.get("line")
    own = owner.get(line, "types/other") if line else "types/other"
    by_action[own][0] += 1
    if m["status"] == "killed":
        by_action[own][1] += 1
    if m["status"] != "killed" or show_all:
        txt = src[line - 1].strip() if line else ""
        print(m["status"], m["op"], m.get("target"), "L%s" % line, own, "|", txt[:110], "| detail:", m.get("detail") or m.get("mutation") or "")
print("\nper owner (total, killed):")
for k, v in by_action.items():
    print(" ", k, v)
print(json.dumps(d.get("summary")))
print(d.get("notes"))
