#!/usr/bin/env python3
"""Classify the survivors of a builtin `fslc mutate` run.

usage: explain.py MUTATE_OUT SPEC DEPTH GHOSTS OUT_JSON
GHOSTS: comma-separated state variables that are ghosts (never read by a
guard). For every survivor the mutated spec is rebuilt from (op, line,
target); `fslc diff OLD NEW --depth DEPTH` decides equivalence (both
refinement directions hold = no_semantic_change). Classes:
  bound-only      type range mutant
  ghost-only      the mutated line writes only a ghost variable
  equivalent      every rebuilt candidate has no semantic change (diff)
  init-reachable  init mutant (judged by hand: see README)
  review          a semantic change that no property catches
"""
import json, os, re, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor

out_file, spec, depth, ghosts, res_file = sys.argv[1:6]
ghosts = set(g for g in ghosts.split(",") if g)
t = open(out_file).read()
d = json.loads(t[t.find("{"):t.rfind("}") + 1])
src = open(spec).read()
lines = src.split("\n")
tmpd = tempfile.mkdtemp(prefix="explain-", dir=os.path.dirname(os.path.abspath(res_file)))

def candidates(m):
    op = m["op"]; ln = m["loc"]["line"] - 1; line = lines[ln]; tgt = m.get("target") or ""
    code = line.split("//")[0]
    outs = []
    def put(new_line):
        L = list(lines);
        if new_line is None:
            del L[ln]
        else:
            L[ln] = new_line
        outs.append("\n".join(L))
    if op in ("requires_remove", "assignment_remove", "fair_remove"):
        if op == "fair_remove":
            put(line.replace("fair action", "action", 1))
        else:
            put(None)
    elif op == "requires_negate":
        body = code.strip()[len("requires"):].strip()
        ind = line[:len(line) - len(line.lstrip())]
        put("%srequires not (%s)" % (ind, body))
    elif op == "equality_operator_flip":
        for mm in re.finditer(r"==|!=", code):
            rep = "!=" if mm.group(0) == "==" else "=="
            put(code[:mm.start()] + rep + code[mm.end():])
    elif op == "enum_constant_swap":
        mm = re.search(r"(\w+)->(\w+)", tgt)
        a, b = mm.group(1), mm.group(2)
        for x in re.finditer(r"\b%s\b" % a, code):
            put(code[:x.start()] + b + code[x.end():])
    elif op in ("integer_literal_plus1", "integer_literal_minus1"):
        k = 1 if op.endswith("plus1") else -1
        for x in re.finditer(r"(?<![\w.])(\d+)(?![\w.])", code):
            put(code[:x.start()] + str(int(x.group(1)) + k) + code[x.end():])
    return outs

def ghost_line(m):
    line = lines[m["loc"]["line"] - 1].strip()
    mm = re.match(r"(\w+)(\[\w+\])?\s*=", line)
    return bool(mm) and mm.group(1) in ghosts

def classify(item):
    i, m = item
    if m["op"].startswith("type_bound"):
        return i, "bound-only", None
    if (m.get("target") or "").startswith("init"):
        return i, "init-reachable", None
    if ghost_line(m):
        return i, "ghost-only", None
    cands = candidates(m)
    if not cands:
        return i, "review", "no candidate rebuilt"
    verdicts = []
    for k, c in enumerate(cands):
        fn = os.path.join(tmpd, "m%d_%d.fsl" % (i, k))
        open(fn, "w").write(c)
        p = subprocess.run(["fslc", "diff", spec, fn, "--depth", depth], capture_output=True, text=True)
        try:
            dd = json.loads(p.stdout[p.stdout.find("{"):])
            verdicts.append(dd.get("summary"))
        except Exception:
            verdicts.append(["error"])
    if all(v == ["no_semantic_change"] for v in verdicts):
        return i, "equivalent", None
    return i, "review", verdicts

surv = [(i, m) for i, m in enumerate(d["mutants"]) if m["status"] == "survived"]
with ThreadPoolExecutor(int(os.environ.get("EXPLAIN_JOBS", "2"))) as ex:  # load limit
    results = list(ex.map(classify, surv))
out = []
from collections import Counter
cnt = Counter()
for (i, cls, info), (_, m) in zip(results, surv):
    ln = m["loc"]["line"] if m.get("loc") else None
    out.append(dict(index=i, op=m["op"], target=m.get("target"), line=ln,
                    text=lines[ln - 1].strip() if ln else "", cls=cls, info=info))
    cnt[cls] += 1
json.dump(out, open(res_file, "w"), indent=1)
print(dict(cnt))
for o in out:
    if o["cls"] == "review":
        print("REVIEW", o["op"], o["target"], "L%s" % o["line"], o["text"][:100], o["info"])
