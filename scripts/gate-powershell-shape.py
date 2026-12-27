"""For scripts/test-gate-powershell-fuzz.mjs: the shape the gate gives to each text of a JSON array (psparse.py), one JSON
line per text, spelled as gate-powershell-shape.ps1 spells the tree of PowerShell's own parser.

    python3 gate-powershell-shape.py <built gate.py> <in.json> <out>
"""
import importlib.util, json, re, sys

spec = importlib.util.spec_from_file_location("built_gate", sys.argv[1])
gate = importlib.util.module_from_spec(spec)
sys.modules["built_gate"] = gate
sys.dont_write_bytecode = True
spec.loader.exec_module(gate)
gate.load_powershell()
sys.setrecursionlimit(5000)


def Q(s): return '"'+s.replace("\\","\\\\").replace('"','\\"').replace("\r","\\r").replace("\n","\\n").replace("\t","\\t").replace("\0","\\0")+'"'
OPS={"+":"plus","-":"minus","*":"multiply","/":"divide","%":"rem","..":"dotdot","??":"questionquestion","f":"format",",":","}
def op(n):
    if n in OPS: return OPS[n]
    if n in ("and","or","xor","band","bor","bxor","shl","shr","is","isnot","as","join"): return n
    if n[0] in "ic" and n[1:] in "eq ne ge gt lt le like notlike match notmatch replace contains notcontains in notin split".split() and n!="in": return n
    return "i"+n
def blk(b):
    p=[]
    if b.a is not None: p.append("(param "+" ".join(par(x) for x in b.a)+")")
    if b.b:
        order={"begin":0,"process":1,"end":2,"clean":3}
        for n,x in sorted(b.b,key=lambda t:order[t[0]]): p.append("("+n+" "+" ".join(D(y) for y in x.v)+")")
    p+= [D(x) for x in b.v if x.k!="trap"]+[D(x) for x in b.v if x.k=="trap"]
    return "{"+" ".join(p)+"}"
def par(x): return x[0]+("="+D(x[1]) if x[1] is not None else "")
def redirs(rs):
    if not rs: return ""
    out=[]
    for r in rs:
        f="0" if r.x=="*" else r.x
        out.append(f+">&"+r.a if r.v==">&" else f+">"+(">" if r.v==">>" else "")+D(r.a))
    return " >"+",".join(sorted(out))
def D(n):
    k=n.k
    if k=="pipe": return "(| "+" ".join(D(x) for x in n.v)+")"
    if k=="chain": return "("+n.v+" "+D(n.a)+" "+D(n.b)+")"
    if k=="bg": return "(bg "+D(n.a)+")"
    if k=="cmd" and n.x and n.v[0].k=="str" and n.v[0].x and gate.PS_NUMBER_RE.fullmatch(n.v[0].v): n.v[0].k="num"   # (`& 7`)
    if k=="cmd" and n.v[-1].k=="str" and n.v[-1].v=="--%" and n.v[-1].x is True: n.v.append(gate.Ps("str",0,0,""))
    if k=="cmd": return "(cmd"+n.x+" "+" ".join(D(x) for x in n.v)+redirs(n.b)+")"
    if k=="expr": return "(expr "+D(n.a)+redirs(n.b)+")"
    if k=="param": return "P"+Q(n.v)+(":"+D(n.a) if n.a is not None else "")
    if k=="str": return "S"+Q(n.v)
    if k=="xstr": return "X("+" ".join(D(x) for x in n.v if not isinstance(x,str))+")"
    if k=="num": return "N"+Q(re.sub("[–—―]","-",n.v))
    if k=="var": return ("@" if n.x else "$")+Q(n.v)
    if k in("sub","arr","sb"): return "("+k+" "+blk(n.v)+")"
    if k=="paren": return "(paren "+D(n.v)+")"
    if k=="hash": return "(hash"+"".join(" "+D(a)+"="+D(b) for a,b in n.v)+")"
    if k=="array": return "(, "+" ".join(D(x) for x in n.v)+")"
    if k=="type": return "(type "+Q(n.v)+")"
    if k=="cast": return "(cast "+Q(n.v)+" "+D(n.a)+")"
    if k=="mem": return "("+("::" if n.x else ".")+" "+D(n.a)+" "+D(n.b)+")"
    if k=="call": return "(call"+("::" if n.x else ".")+" "+D(n.a)+" "+D(n.b)+"".join(" "+D(x) for x in n.v)+")"
    if k=="idx": return "(idx "+D(n.a)+" "+D(n.b)+")"
    if k=="bin": return "(bin "+op(n.v)+" "+D(n.a)+" "+D(n.b)+")"
    if k=="un": return "(un "+{"!":"exclaim","-":"minus","+":"plus","++":"plusplus","--":"minusminus","post++":"postfixplusplus","post--":"postfixminusminus"}.get(n.v,"isplit" if n.v=="split" else n.v)+" "+D(n.a)+")"
    if k=="tern": return "(? "+" ".join(D(x) for x in n.v)+")"
    if k=="assign": return "(= "+{"=":"equals","+=":"plusequals","-=":"minusequals","*=":"multiplyequals","/=":"divideequals","%=":"remainderequals","??=":"questionquestionequals"}[n.v]+" "+D(n.a)+" "+D(n.b)+")"
    if k=="if": return "(if"+"".join(" "+D(c)+" "+blk(b) for c,b in n.v)+(" else "+blk(n.b) if n.b else "")+")"
    if k=="loop": return "("+n.v+" "+(D(n.a)+" "+blk(n.b) if n.v=="while" else blk(n.b)+" "+D(n.a))+")"
    if k=="for": return "(for "+" ".join("-" if x is None else D(x) for x in n.v)+" "+blk(n.b)+")"
    if k=="foreach": return "(foreach "+D(n.v[0])+" "+D(n.v[1])+" "+blk(n.b)+")"
    if k=="switch": return "(switch "+D(n.a)+"".join(" "+D(a)+" "+blk(b) for a,b in n.v)+(" default "+blk(n.b) if n.b else "")+")"
    if k=="try": return "(try "+blk(n.b)+"".join(" catch "+blk(x) for x in n.v)+(" finally "+blk(n.a) if n.a else "")+")"
    if k=="trap": return "(trap "+blk(n.b)+")"
    if k=="function": return "(function "+Q(n.v)+" "+("(params "+" ".join(par(x) for x in n.a)+") " if n.a else "")+blk(n.b.b[0][1] if n.x=="filter" else n.b)+")"
    if k=="leave": return "("+n.v+(" "+D(n.a) if n.a is not None and n.a.k!="label" else "")+")"
    raise Exception(k)


with open(sys.argv[2], encoding="utf-8") as f:
    texts = json.load(f)
with open(sys.argv[3], "w", encoding="utf-8") as f:
    for t in texts:
        try:
            r = {"e": 0, "m": "", "t": blk(gate.parse_powershell(t)[0])}
        except gate.ParseError as e:
            r = {"e": 1, "m": str(e), "t": ""}
        f.write(json.dumps(r) + "\n")
