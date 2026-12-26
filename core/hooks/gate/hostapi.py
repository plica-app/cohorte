"""`HostApi`: `curl`/`wget` straight to the host's API (api.github.com, GitHub Enterprise, GitLab),
judged like the same `gh api` / `glab api` call (defaultbranch.py); the options a curl config
file holds; and `hub`, which is git with commands of its own.
"""

import json
import posixpath
import re

from .shell import DYN, static_word
from .options import OptSpec, read_options
from .indirect import STDIN_FILES

# (every option of theirs that takes a value, so that no value is read as a URL)
CURL_SPEC = OptSpec("""X|request= d|data= data-raw= data-binary= data-ascii= data-urlencode= json= F|form=
form-string= G|get I|head T|upload-file= K|config= url= url-query= H|header= u|user= A|user-agent= e|referer=
b|cookie= c|cookie-jar= D|dump-header= o|output= output-dir= w|write-out= m|max-time= connect-timeout= retry=
retry-delay= retry-max-time= max-redirs= x|proxy= U|proxy-user= proxy-header= noproxy= preproxy= E|cert= key=
cert-type= key-type= cacert= capath= pinnedpubkey= ciphers= tls-max= r|range= C|continue-at= Y|speed-limit=
y|speed-time= z|time-cond= Q|quote= P|ftp-port= t|telnet-option= limit-rate= rate= resolve= connect-to= interface=
local-port= dns-servers= unix-socket= abstract-unix-socket= trace= trace-ascii= stderr= etag-save= etag-compare=
hsts= alt-svc= libcurl= oauth2-bearer= aws-sigv4= max-filesize= parallel-max= expect100-timeout= keepalive-time=
socks5= socks5-hostname= socks4= socks4a= doh-url= variable= proto= proto-default= proto-redir= netrc-file=
request-target= s|silent S|show-error L|location location-trusted f|fail fail-with-body fail-early i|include
O|remote-name remote-name-all J|remote-header-name k|insecure v|verbose g|globoff a|append j l M n|netrc N|no-buffer
p q|disable R|remote-time Z|parallel compressed http1.0 http1.1 http2 http3 no-progress-meter progress-bar
retry-all-errors retry-connrefused create-dirs ssl-reqd anyauth basic digest negotiate 0 1 2 3 4|ipv4 6|ipv6 #
post301 post302 post303 raw tcp-nodelay path-as-is next""")
WGET_SPEC = OptSpec("""method= post-data= post-file= body-data= body-file= header= O|output-document= o|output-file=
a|append-output= P|directory-prefix= save-cookies= load-cookies= warc-file= e|execute= t|tries= T|timeout= w|wait=
Q|quota= U|user-agent= l|level= A|accept= R|reject= D|domains= I|include-directories= X|exclude-directories=
B|base= i|input-file= user= password= http-user= http-password= referer= max-redirect= limit-rate= config= bind-address=
ca-certificate= certificate= private-key= secure-protocol= progress= retry-on-http-error= waitretry= S|server-response
q|quiet v|verbose d|debug c|continue N|timestamping r|recursive k|convert-links p|page-requisites m|mirror
b|background F x E H L K n 4 6 content-on-error no-check-certificate content-disposition show-progress""")
HOST_URL_RE = re.compile(r"^(?:https?://)?(?:[^/@\s]*@)?([A-Za-z0-9.-]+)(?::\d+)?(/.*)$", re.I | re.S)
LOCAL_HOST_RE = re.compile(r"^(localhost|127\.[\d.]+|0\.0\.0\.0)$", re.I)
# a route of the API behind a host in a variable (`"$API/repos/o/r/pulls/1/merge"`)
HOST_ROUTE_RE = re.compile(r"^\x00(/repos/[^/]+/[^/]+/(?:git/refs|merges|pulls/[^/]+/merge|branches/|rulesets)\b.*)$", re.S)
CURL_DATA = ("--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode", "--json", "--form", "--form-string")
WGET_DATA = ("--post-data", "--body-data")
WGET_FILES = ("--post-file", "--body-file")
# hub's own commands: every other one is git's
HUB_OWN = set("""api browse ci-status compare create delete fork gist issue pr pull-request release sync
alias help version""".split())


def config_options(text):
    """The options of a curl config file as command-line words: `url = "x"`, `-o x`, `output: x`,
    `insecure`."""
    out = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        m = re.match(r"^(-{0,2}[A-Za-z0-9][\w.-]*)(?:\s*[=:]\s*|\s+|$)(.*)$", line)
        if not m:
            continue
        opt, val = m.group(1), m.group(2).strip()
        q = re.match(r'^"((?:[^"\\]|\\.)*)"', val)
        if q:
            val = re.sub(r"\\(.)", lambda e: {"n": "\n", "t": "\t", "r": "\r", "v": "\v"}.get(e.group(1), e.group(1)),
                         q.group(1))
        elif val:
            val = val.split()[0]
        out.append(static_word(opt if opt.startswith("-") else "--" + opt))
        if val or q:
            out.append(static_word(val))
    return out


def body_fields(words):
    """The words `gh api` would be given for the body of a request (`-f name=value`): a JSON
    object field by field, a form as it is; `--input` when a part of it cannot be read."""
    out = []
    for w in words:
        v = w.value
        if v.startswith("@") or (w.dynamic and not v.strip(DYN + " \n")):
            out += [static_word("--input"), static_word("-")]
            continue
        try:
            obj = None if w.dynamic else json.loads(v)
        except ValueError:
            obj = None
        if isinstance(obj, dict):
            pairs = ["%s=%s" % (k, x if isinstance(x, str) else json.dumps(x)) for k, x in obj.items()]
        elif v.lstrip()[:1] in ("{", "["):
            pairs = ["%s=%s" % p for p in re.findall(r"\"([\w-]+)\"\s*:\s*\"?((?:[^\"\\,}]|\\.)*)", v)]
            out += [static_word("--input"), static_word("-")]
        else:
            pairs = v.split("&")
        for p in pairs:
            f = static_word(p)
            f.dynamic = DYN in p
            out += [static_word("-f"), f]
    return out


def written_options(o, but=()):
    """The options read into `o` as command-line words again, those of `but` left out."""
    out = []
    for name in sorted(o.flags):
        if name in but:
            continue
        vals = o.values.get(name)
        out += [x for v in vals for x in (static_word(name), v)] if vals else [static_word(name)]
    return out


class HostApi(object):
    def host_api(self, inv, seg, state, depth):
        if inv.name == "curl":
            self.curl_config(inv, seg, state, depth)
        if inv.name in ("curl", "wget"):
            self.host_request(inv, seg, state)

    def curl_config(self, inv, seg, state, depth):
        """`curl -K <file>`: the options the file holds, judged with those of the command."""
        o = read_options(inv.args, CURL_SPEC)
        for w in o.values.get("--config", ()):
            if w.dynamic:
                known = self.known_words(w, state)
                if known is None or len(known) != 1:
                    self.opaque("`curl -K` reads its options from a file computed at run time", w.raw)
                    continue
                w = known[0]
            m = re.match(r"^/(?:dev|proc/self)/fd/(\d+)$", w.value)
            text = None
            if w.value == "-" or w.value in STDIN_FILES or m:
                src = self.descriptors(seg, state).get(m.group(1) if m else "0")
                if src is None:
                    continue
                text = src.text if src.text is not None else self.source_text(src, state)
                w = src.file if text is None and src.file is not None else w
                if text is None and src.file is None:
                    self.opaque("`curl -K` reads its options from an input built at run time", src.raw)
                    continue
            if text is None:
                text = state.chain.contents.get(self.written_key(w, state))
                if text is None and self.was_written(w, state):
                    self.opaque("`curl -K` reads its options from a file written earlier in this same "
                                "command", w.value)
                    continue
            if text is None:
                try:
                    with open(self.path_key(w, state), "r", encoding="utf-8", errors="replace") as fh:
                        text = fh.read(65536)
                except OSError:
                    continue
            words = config_options(text)
            if any(x.value in ("-K", "--config") for x in words):
                self.opaque("`curl -K` reads a file that names another one", w.value)
                words = [x for x in words if x.value not in ("-K", "--config")]
            self.synthetic([static_word("curl")] + written_options(o, ("--config",)) + words + o.positionals, seg,
                           state, depth)

    def host_request(self, inv, seg, state):
        """`curl -X DELETE https://api.github.com/repos/o/r/git/refs/heads/main` is `gh api -X
        DELETE repos/o/r/git/refs/heads/main`: the same floor, the same answers."""
        o = read_options(inv.args, CURL_SPEC if inv.name == "curl" else WGET_SPEC)
        curl = inv.name == "curl"
        data = [w for opt in (CURL_DATA if curl else WGET_DATA) for w in o.values.get(opt, ())]
        data += [static_word("@") for opt in WGET_FILES if not curl for _ in o.values.get(opt, ())]
        method = o.value("--request" if curl else "--method")
        if method is not None and method.dynamic:
            method = (self.known_words(method, state) or [method])[0]
        if method is None:
            method = static_word("GET" if o.has("--get") else "HEAD" if curl and o.has("--head") else
                                 "POST" if data else "PUT" if o.has("--upload-file") else "GET")
        if o.has("--get"):
            data = []
        if not method.dynamic and method.value.upper() in ("GET", "HEAD") and not data:
            return
        fields = body_fields([x for w in data for x in (self.known_words(w, state) or [w] if w.dynamic else [w])])
        if o.has("--upload-file"):
            fields += [static_word("--input"), static_word("-")]
        for u in o.positionals + o.values.get("--url", []):
            for w in (self.known_words(u, state) or [u]) if u.dynamic else [u]:
                route = HOST_ROUTE_RE.match(w.value)
                m = HOST_URL_RE.match("api.github.com" + route.group(1) if route else w.value)
                if not m or DYN in m.group(1) or LOCAL_HOST_RE.match(m.group(1)):
                    continue
                host, path = m.group(1).lower(), m.group(2)
                tool = "gh"
                if host == "api.github.com":
                    pass
                elif re.match(r"^/api/(v3/|graphql\b)", path) and not path.startswith("/api/graphql/"):
                    path = re.sub(r"^/api(/v3)?", "", path)
                elif path.startswith("/api/v4/projects/"):
                    tool, path = "glab", path[len("/api/v4"):]
                else:
                    continue
                # (curl's own `{a}` and `[a-a]`, `/../` and `//`: the route the host gets)
                path = re.sub(r"\{([^{},]*)\}|\[(.)-\2\]", lambda g: g.group(1) or g.group(2) or "", path)
                head, q, query = path.partition("?")
                ep = static_word(posixpath.normpath(re.sub(r"/{2,}", "/", head)).lstrip("/") + q + query)
                ep.dynamic = DYN in ep.value
                ep.raw = w.raw
                call = type(inv)(tool, [static_word("api"), static_word("-X"), method, ep] + fields, seg)
                n = len(self.findings)
                self.default_floor(call, state, False)
                self.findings[n:] = [(lv, re.sub(r"`(gh|glab) api", "`%s`, like `%s api" % (inv.name, tool), why))
                                     for lv, why in self.findings[n:]]

    def hub_words(self, args):
        """`hub` is git with commands of its own: ("git"|"gh"|None, words) for the command it
        stands for (`hub push -f`, `hub api …`, `hub pull-request`)."""
        k = next((i for i, w in enumerate(args) if w.dynamic or not w.value.startswith("-")), None)
        sub = args[k].value if k is not None and not args[k].dynamic else None
        if sub == "api":                # (its `-t` is a flag, gh's takes a value)
            return "gh", [w for w in args[k:] if w.dynamic or w.value not in ("-t", "--flat")]
        if sub == "delete":
            return "gh", [static_word("repo")] + args[k:]
        if sub == "pull-request":
            swap = {"-b": "-B", "-h": "-H", "-p": "--fill"}
            return "gh", [static_word("pr"), static_word("create")] + [
                static_word(swap[w.value]) if not w.dynamic and w.value in swap else w for w in args[k + 1:]]
        return (None, args) if sub in HUB_OWN else ("git", args)
