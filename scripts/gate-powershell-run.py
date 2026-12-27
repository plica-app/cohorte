"""For scripts/test-gate-powershell-run.mjs: what the gate read of each text of a JSON array, one JSON line per text: `null`
when it says it cannot tell, else the words of each call of `prog`; a word with a hole has `\\u0000` there, and a word
that may be any number of them is `null`.

    python3 gate-powershell-run.py <built gate.py> <in.json> <out>
"""
import importlib.util, json, sys

spec = importlib.util.spec_from_file_location("built_gate", sys.argv[1])
gate = importlib.util.module_from_spec(spec)
sys.modules["built_gate"] = gate
sys.dont_write_bytecode = True
spec.loader.exec_module(gate)
gate.load_powershell()
OPENERS = ("do", "then", "else", "elif", "if", "while", "{", "(", "!", "fi", "done")


def read(text):
    try:
        r = gate.read_powershell(text)
        if r.notes:
            return None
        segs = gate.parse_command(r.text)
    except gate.ParseError:
        return None
    out = []
    for seg in segs:
        words = [w.value for w in seg.words]
        while words and words[0] in OPENERS:
            words.pop(0)
        if words and gate.DYN in words[0]:
            return None
        if words and words[0] == "prog":
            out.append([None if gate.DYN in w and not w.replace(gate.DYN, "") else w.replace(gate.DYN, "\0") for w in words[1:]])
    return out


with open(sys.argv[2], encoding="utf-8") as fh, open(sys.argv[3], "w", encoding="utf-8", newline="\n") as out:
    for t in json.load(fh):
        try:
            got = read(t)
        except Exception as e:
            got = "crash: %s: %s" % (type(e).__name__, e)
        out.write(json.dumps(got) + "\n")
