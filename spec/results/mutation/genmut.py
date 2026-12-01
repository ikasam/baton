#!/usr/bin/env python3
"""Generate an external mutant catalog for spec/lifecycle.fsl and apply it
to each verification variant.

usage: genmut.py CATALOG_OUT        -> writes catalog.json (list of mutants)
       genmut.py apply CATALOG VARIANT.fsl OUT.jsonl [IDS_FILE]
                                     -> mutated_spec JSONL for the variant

Operators (the model region = definitions used by actions + all actions;
property-only definitions, invariants, trans, leadsTo, reachables are never
mutated):
  requires_remove, requires_negate        each `requires` line
  assignment_remove                       each assignment line in an action
  eq_flip (== <-> !=), andor_swap (and <-> or), not_remove,
  bool_flip (true <-> false), int_plus1   each occurrence in a requires,
                                          assignment or definition line
  enum_swap                               each enum literal occurrence; for
     Phase (22 members) only to its predecessor and successor in the
     declaration order and to Running (sampled); for every other enum to all
     other members
  fair_remove                             each `fair action`
  init_*                                  the same token operators on the init
                                          block (only applied to the 'run'
                                          variant, whose init is the model's)
"""
import json, re, sys, os

# repo root = four levels up from spec/results/mutation/<this file>
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
SRC = os.path.join(ROOT, "spec", "lifecycle.fsl")

ENUMS = {}
PROP_ONLY_DEFS = {"edge", "inE58", "inS710", "inS26"}

def parse_enums(text):
    for m in re.finditer(r"enum\s+(\w+)\s*\{([^}]*)\}", text):
        ENUMS[m.group(1)] = [x.strip() for x in m.group(2).split(",") if x.strip()]

def member_enum(tok):
    for e, ms in ENUMS.items():
        if tok in ms:
            return e
    return None

def swaps_for(tok):
    e = member_enum(tok)
    ms = ENUMS[e]
    if e == "Phase":
        i = ms.index(tok)
        alts = {ms[(i - 1) % len(ms)], ms[(i + 1) % len(ms)], "Running"}
        alts.discard(tok)
        return sorted(alts)
    if e == "LOp":
        # the operation ghost (42 members): neighbours in declaration order and ONone
        i = ms.index(tok)
        alts = {ms[(i - 1) % len(ms)], ms[(i + 1) % len(ms)], "ONone"}
        alts.discard(tok)
        return sorted(alts)
    return [m for m in ms if m != tok]

def region_lines(lines):
    """Yield (index, kind, owner) for mutable lines."""
    owner = None
    in_init = False
    stop = None
    for i, ln in enumerate(lines):
        if "// ---- auxiliary invariants" in ln:
            stop = i
            break
    for i, ln in enumerate(lines[:stop]):
        s = ln.strip()
        if re.match(r"init\s*\{", s):
            in_init = True; owner = "init"; continue
        m = re.match(r"(fair\s+)?action\s+(\w+)", s)
        if m:
            in_init = False; owner = m.group(2)
            yield i, "action_head", owner
            continue
        m = re.match(r"def\s+(\w+)", s)
        if m:
            in_init = False
            owner = "def:" + m.group(1)
            if m.group(1) in PROP_ONLY_DEFS:
                owner = None
            else:
                yield i, "def", owner
            continue
        if owner is None:
            continue
        if owner.startswith("def:"):
            if s.startswith("else") or s.startswith("if") or s.startswith("or ") or s.startswith("and "):
                yield i, "def", owner
            else:
                owner = None
            continue
        if s.startswith("requires"):
            yield i, "requires", owner
        elif re.match(r"[\w\[\]]+\s*=\s*", s) and not s.startswith("//"):
            yield i, "init_assign" if owner == "init" else "assign", owner
        elif s.startswith("else if") or s.startswith("else "):
            yield i, "assign_cont", owner

TOKEN_OPS = [
    ("eq_flip", r"==", "!="), ("eq_flip", r"!=", "=="),
    ("andor_swap", r" and ", " or "), ("andor_swap", r" or ", " and "),
    ("not_remove", r"\bnot ", ""),
    ("bool_flip", r"\btrue\b", "false"), ("bool_flip", r"\bfalse\b", "true"),
]

def token_mutants(line):
    # skip the comment part
    code = line.split("//")[0]
    out = []
    for op, pat, rep in TOKEN_OPS:
        for m in re.finditer(pat, code):
            out.append((op, code[:m.start()] + rep + code[m.end():]))
    for m in re.finditer(r"(?<![\w.])(\d+)(?![\w.])", code):
        if "[" in code[max(0, m.start() - 1):m.start()]:
            continue
        out.append(("int_plus1", code[:m.start()] + str(int(m.group(1)) + 1) + code[m.end():]))
    for m in re.finditer(r"\b([A-Z]\w*)\b", code):
        tok = m.group(1)
        if member_enum(tok) is None:
            continue
        for alt in swaps_for(tok):
            out.append(("enum_swap:%s->%s" % (tok, alt), code[:m.start()] + alt + code[m.end():]))
    tail = line[len(code):]
    return [(op, new + tail) for op, new in out]

def catalog(text):
    parse_enums(text)
    lines = text.split("\n")
    cat = []
    for i, kind, owner in region_lines(lines):
        ln = lines[i]
        if kind == "action_head":
            if ln.strip().startswith("fair "):
                cat.append(dict(owner=owner, op="fair_remove", line=i, old=ln, new=ln.replace("fair action", "action", 1)))
            continue
        if kind == "requires":
            body = ln.strip()[len("requires"):].strip()
            ind = ln[:len(ln) - len(ln.lstrip())]
            cat.append(dict(owner=owner, op="requires_remove", line=i, old=ln, new=""))
            cat.append(dict(owner=owner, op="requires_negate", line=i, old=ln, new="%srequires not (%s)" % (ind, body.split("//")[0].strip())))
        if kind == "assign":
            cat.append(dict(owner=owner, op="assignment_remove", line=i, old=ln, new=""))
        for op, new in token_mutants(ln):
            if kind == "init_assign":
                op = "init_" + op
            cat.append(dict(owner=owner, op=op, line=i, old=ln, new=new))
    # occurrence rank of the mutated line among identical lines of the same
    # owner (action / definition / init), and how many such lines it has
    owned = {}
    for i, kind, owner in region_lines(lines):
        owned.setdefault(owner, []).append(i)
    for k, m in enumerate(cat):
        m["id"] = k
        same = [i for i in owned[m["owner"]] if lines[i] == m["old"]]
        m["owner_rank"] = same.index(m["line"])
        m["owner_count"] = len(same)
    return cat

def apply(cat_file, variant, out, ids_file=None):
    """Write the mutants for VARIANT. Each mutation is located inside its
    owning action / definition / init block of the variant, at the same
    occurrence rank among identical lines of that owner; a mutant whose owner
    does not hold the line exactly as often as in the model is not placed
    (listed in OUT.unplaced) instead of being applied elsewhere."""
    cat = json.load(open(cat_file))
    ids = None
    if ids_file:
        ids = set(int(x) for x in open(ids_file).read().split())
    vlines = open(variant).read().split("\n")
    owned = {}
    for i, kind, owner in region_lines(vlines):
        owned.setdefault(owner, []).append(i)
    n, unplaced = 0, []
    with open(out, "w") as f:
        for m in cat:
            if ids is not None and m["id"] not in ids:
                continue
            same = [i for i in owned.get(m["owner"], []) if vlines[i] == m["old"]]
            if len(same) != m["owner_count"]:
                unplaced.append("m%d %s %s: %d matches in the owner, expected %d" % (m["id"], m["owner"], m["op"], len(same), m["owner_count"]))
                continue
            j = same[m["owner_rank"]]
            new_lines = vlines[:j] + ([m["new"]] if m["new"] != "" else []) + vlines[j + 1:]
            f.write(json.dumps({"mutated_spec": "\n".join(new_lines), "label": "m%d %s %s" % (m["id"], m["owner"], m["op"])}) + "\n")
            n += 1
    open(out + ".unplaced", "w").write("\n".join(unplaced) + ("\n" if unplaced else ""))
    print("wrote", n, "mutants to", out, "; not placed:", len(unplaced))

if __name__ == "__main__":
    if sys.argv[1] == "apply":
        apply(*sys.argv[2:])
    else:
        cat = catalog(open(SRC).read())
        json.dump(cat, open(sys.argv[1], "w"), indent=0)
        from collections import Counter
        print(len(cat), "mutants")
        print(Counter(m["owner"] for m in cat))
        print(Counter(m["op"].split(":")[0] for m in cat))
