#!/usr/bin/env python3
# env-tool-source: code-workspace@fe0612d
"""Generate, rotate and validate a production .env file from an annotated template.

Self-contained (Python 3.8+, stdlib only) so it can be vendored into any repo as
`scripts/env-tool.py` and run on a deploy host that has no ~/code/.workspace.
See conventions/env.md (ADR 0011). The `env-tool-source:` line above is
`canonical` in the workspace copy; a vendored copy records the source commit
there, and bin/check-env.py compares the rest of the file against canonical.

Subcommands:
  init   copy the template to the env file (never overwrites), chmod 600, then
         fill generatable secrets (same as `keys`)
  keys   fill EMPTY variables carrying a @gen= tag; never overwrites a non-empty
         value unless --rotate NAME, which generates a new value and moves the
         old one into NAME_FALLBACK (or the var named by @fallback=)
  check  validate the env file against the template's tags (required, length,
         weak/rejected values, drift, dev-only COMPOSE_PROFILES)

Tags live in the trailing comment of a template line:
  JWT_SECRET=      # @gen=b64:48 @min=32 @required
  POSTGRES_PASSWORD=  # @gen=hex:24 @reject=postgres,password @norotate
  FERNET_KEY=      # @gen=fernet @fallback=FERNET_KEYS_FALLBACK
  DOMAIN_APP=      # @required
Generators: hex:N (N random bytes, hex), b64:N (urlsafe base64 of N bytes, no
padding), fernet (urlsafe base64 of 32 bytes), uuid.
Other tags: @min=N, @reject=a,b, @fallback=NAME, @norotate (refuse --rotate: for
secrets baked into a data volume, e.g. a Postgres password).

Secret values are never printed; messages name variables only. The env file is
rewritten atomically (temp file + rename), keeping comments and layout, mode 0600.

Defaults: --env .env.production, --template .env.production.example. If the
template is absent, the env file's own tags (copied from the template by `init`)
are used and the drift check is skipped.

Exit status: 0 ok; 1 `check` found errors (or warnings with --strict);
2 usage error, unreadable/unwritable file, or an invalid tag.
"""
import argparse
import base64
import os
import re
import secrets
import sys
import tempfile
import uuid

DEFAULT_ENV = ".env.production"
DEFAULT_TEMPLATE = ".env.production.example"

LINE_RE = re.compile(r"^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)(\s*=)(.*?)(\r?\n)?$", re.S)
TAG_RE = re.compile(r"(?:^|\s)@([a-z][a-z-]*)(?:=(\S*))?")
SECRETISH_RE = re.compile(r"(SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE|_KEY$|^KEY$)", re.I)
WEAK_EXACT = {"changeme", "password", "postgres", "admin", "secret", "example"}
WEAK_PREFIX = ("change-me", "changeme", "your-", "develop-secret", "dev-secret")
DEV_PROFILES = ("pgadmin", "temporal-ui", "mailpit", "adminer")


class EnvToolError(Exception):
    """Usage or I/O problem (exit 2)."""


# --- parsing ---------------------------------------------------------------

class Line:
    """One physical line. For assignments: head + valraw + tail == raw sans EOL."""

    def __init__(self, raw):
        self.raw = raw
        self.key = None
        self.tags = {}
        m = LINE_RE.match(raw)
        if not m:
            return
        prefix, self.key, eq, rest, self.eol = m.group(1), m.group(2), m.group(3), m.group(4), m.group(5) or ""
        ws = len(rest) - len(rest.lstrip(" \t"))
        body = rest[ws:]
        self.head = prefix + self.key + eq
        if body[:1] in ('"', "'"):
            q, i = body[0], 1
            while i < len(body) and body[i] != q:
                i += 2 if (q == '"' and body[i] == "\\") else 1
            end = min(i, len(body) - 1)
            self.head += rest[:ws]
            self.valraw, self.tail = body[: end + 1], body[end + 1:]
            self.value = self.valraw[1:-1] if i < len(body) else self.valraw[1:]
        elif body.startswith("#") or not body:
            self.valraw, self.value, self.tail = "", "", rest
        else:
            m2 = re.search(r"\s#", body)
            self.valraw = (body[: m2.start()] if m2 else body).rstrip()
            self.tail = body[len(self.valraw):]
            self.value = self.valraw
            self.head += rest[:ws]
        if "#" in self.tail:
            self.tags = parse_tags(self.tail[self.tail.index("#"):])

    def with_value(self, value):
        return self.head + fmt_value(value) + self.tail + self.eol


def fmt_value(v):
    return '"%s"' % v.replace('"', '\\"') if re.search(r"[\s#\"']", v) else v


def parse_tags(comment):
    tags = {}
    for name, val in TAG_RE.findall(comment):
        tags[name] = True if val == "" else val
    return tags


class EnvFile:
    def __init__(self, text=""):
        self.nl = "\r\n" if "\r\n" in text else "\n"
        self.lines = [Line(l) for l in text.splitlines(True)]

    @classmethod
    def read(cls, path):
        try:
            with open(path, newline="") as f:
                return cls(f.read())
        except OSError as e:
            raise EnvToolError("cannot read %s: %s" % (path, e.strerror))

    def keys(self):
        return [l.key for l in self.lines if l.key]

    def line(self, key):
        found = [l for l in self.lines if l.key == key]
        return found[-1] if found else None  # last assignment wins

    def get(self, key):
        l = self.line(key)
        return l.value if l else None

    def set(self, key, value):
        l = self.line(key)
        if l is None:
            if self.lines and not self.lines[-1].raw.endswith("\n"):
                self.lines[-1] = Line(self.lines[-1].raw + self.nl)
            self.lines.append(Line("%s=%s%s" % (key, fmt_value(value), self.nl)))
        else:
            i = self.lines.index(l)
            self.lines[i] = Line(l.with_value(value))

    def append_raw(self, text):
        if self.lines and not self.lines[-1].raw.endswith("\n"):
            self.lines[-1] = Line(self.lines[-1].raw + self.nl)
        self.lines.append(Line(text + self.nl))

    def render(self):
        return "".join(l.raw for l in self.lines)

    def tags(self):
        return {l.key: l.tags for l in self.lines if l.key and l.tags}


def write_atomic(path, text):
    d = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".env-tool.")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", newline="") as f:
            f.write(text)
        os.replace(tmp, path)
    except OSError as e:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise EnvToolError("cannot write %s: %s" % (path, e.strerror))


# --- generators ------------------------------------------------------------

def generate(spec):
    kind, _, arg = spec.partition(":")
    try:
        if kind == "hex" and arg.isdigit() and int(arg) > 0:
            return secrets.token_hex(int(arg))
        if kind == "b64" and arg.isdigit() and int(arg) > 0:
            return base64.urlsafe_b64encode(secrets.token_bytes(int(arg))).decode().rstrip("=")
        if kind == "fernet" and not arg:
            return base64.urlsafe_b64encode(secrets.token_bytes(32)).decode()
        if kind == "uuid" and not arg:
            return str(uuid.uuid4())
    except ValueError:
        pass
    raise EnvToolError("invalid @gen spec %r (use hex:N, b64:N, fernet, uuid)" % spec)


# --- tag sources -----------------------------------------------------------

def load_tags(env, template_path, explicit):
    """Returns (tags, template EnvFile or None). Template tags win over the env file's own."""
    tpl = None
    if os.path.exists(template_path):
        tpl = EnvFile.read(template_path)
    elif explicit:
        raise EnvToolError("template not found: %s" % template_path)
    tags = dict(env.tags())
    if tpl:
        tags.update(tpl.tags())
    return tags, tpl


def fill_empty(env, tags):
    filled = []
    for key, t in tags.items():
        if "gen" in t and t["gen"] is not True and (key in env.keys()) and env.get(key) == "":
            env.set(key, generate(t["gen"]))
            filled.append(key)
    return filled


# --- subcommands -----------------------------------------------------------

def cmd_keys(a, out=sys.stdout):
    env = EnvFile.read(a.env)
    tags, _ = load_tags(env, a.template, a.explicit_template)
    for name in a.rotate or []:
        t = tags.get(name, {})
        if "gen" not in t or t["gen"] is True:
            raise EnvToolError("%s has no @gen= tag; cannot rotate" % name)
        if "norotate" in t:
            raise EnvToolError("%s is tagged @norotate (changing it alone would break data already encrypted/stored with it)" % name)
    # Ensure vars to fill exist in the env file (an unset @gen var is missing, not empty).
    present = set(env.keys())
    for key, t in tags.items():
        if "gen" in t and key not in present and key not in (a.rotate or []):
            env.set(key, "")
    rotated = []
    for name in a.rotate or []:
        new, old = generate(tags[name]["gen"]), env.get(name) or ""
        fb = tags[name].get("fallback")
        fb = fb if isinstance(fb, str) else name + "_FALLBACK"
        if old:
            prev = env.get(fb) or ""
            env.set(fb, old + ("," + prev if prev else ""))
        env.set(name, new)
        rotated.append((name, fb, bool(old)))
    filled = [k for k in fill_empty(env, tags) if k not in (a.rotate or [])]
    write_atomic(a.env, env.render())
    for k in filled:
        print("generated %s" % k, file=out)
    for name, fb, had in rotated:
        print("rotated %s%s" % (name, " (previous value moved to %s)" % fb if had else ""), file=out)
    if rotated:
        print("note: the app must read the fallback var(s) listed above, and re-encrypt stored data "
              "before the old value is removed from them", file=out)
    if not filled and not rotated:
        print("nothing to generate", file=out)
    return 0


def cmd_init(a, out=sys.stdout):
    if os.path.exists(a.env):
        print("%s exists; not overwritten" % a.env, file=out)
    else:
        if not os.path.exists(a.template):
            raise EnvToolError("template not found: %s" % a.template)
        write_atomic(a.env, EnvFile.read(a.template).render())
        print("created %s from %s (mode 600)" % (a.env, a.template), file=out)
    a.rotate = None
    a.explicit_template = True
    return cmd_keys(a, out)


def weak(value):
    v = value.strip().lower().replace("_", "-")
    return v in WEAK_EXACT or v.startswith(WEAK_PREFIX)


def cmd_check(a, out=sys.stdout):
    if not os.path.exists(a.env):
        print("ERROR: %s not found (run `init`)" % a.env, file=out)
        return 1
    env = EnvFile.read(a.env)
    tags, tpl = load_tags(env, a.template, a.explicit_template)
    errors, warns = [], []

    if tpl:
        missing = [k for k in tpl.keys() if k not in set(env.keys())]
        if a.fix and missing:
            env.append_raw("# added by env-tool check --fix")
            seen = set()
            for k in missing:
                if k in seen:
                    continue
                seen.add(k)
                tl = tpl.line(k)
                val = tl.value
                if val == "" and isinstance(tl.tags.get("gen"), str):
                    val = generate(tl.tags["gen"])
                env.append_raw(tl.with_value(val).rstrip("\r\n"))
            write_atomic(a.env, env.render())
            print("fixed: appended %d missing variable(s): %s" % (len(seen), ", ".join(sorted(seen))), file=out)
            missing = []
        for k in dict.fromkeys(missing):
            if "required" not in tags.get(k, {}):
                warns.append("%s: in template but missing from env file (drift; use --fix)" % k)
        known = set(tpl.keys())
        for k, t in tags.items():  # rotation fallbacks are expected extras
            if "gen" in t:
                known.add(t["fallback"] if isinstance(t.get("fallback"), str) else k + "_FALLBACK")
        for k in dict.fromkeys(env.keys()):
            if k not in known:
                warns.append("%s: in env file but not in template (unknown)" % k)

    for key, t in sorted(tags.items()):
        val = env.get(key)
        if val is None or val == "":
            if "required" in t:
                errors.append("%s: required but %s" % (key, "missing" if val is None else "empty"))
            elif isinstance(t.get("gen"), str) and val == "":
                warns.append("%s: empty but generatable (run `keys`)" % key)
            continue
        if isinstance(t.get("min"), str):
            if not t["min"].isdigit():
                raise EnvToolError("%s: invalid @min=%s" % (key, t["min"]))
            if len(val) < int(t["min"]):
                errors.append("%s: shorter than @min=%s" % (key, t["min"]))
        rejects = [r.lower() for r in (t.get("reject") or "").split(",") if r] if isinstance(t.get("reject"), str) else []
        if val.lower() in rejects:
            errors.append("%s: value is on its @reject list" % key)
        elif (SECRETISH_RE.search(key) or "gen" in t or "min" in t) and weak(val):
            errors.append("%s: weak or placeholder value" % key)

    # Weak values for secret-looking vars the template does not tag at all.
    for k in dict.fromkeys(env.keys()):
        if k not in tags and SECRETISH_RE.search(k) and env.get(k) and weak(env.get(k)):
            errors.append("%s: weak or placeholder value" % k)

    prof = env.get("COMPOSE_PROFILES")
    if prof:
        bad = [p for p in re.split(r"[,\s]+", prof) if p in DEV_PROFILES]
        if bad:
            warns.append("COMPOSE_PROFILES enables dev-only profile(s): %s (not for deploy hosts)" % ", ".join(bad))

    for e in errors:
        print("ERROR %s" % e, file=out)
    for w in warns:
        print("WARN  %s" % w, file=out)
    print("%d error(s), %d warning(s)" % (len(errors), len(warns)), file=out)
    return 1 if errors or (a.strict and warns) else 0


# --- CLI -------------------------------------------------------------------

def build_parser():
    ap = argparse.ArgumentParser(prog="env-tool.py", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        p.add_argument("--env", default=DEFAULT_ENV, help="env file (default %s)" % DEFAULT_ENV)
        p.add_argument("--template", default=None, help="annotated template (default %s)" % DEFAULT_TEMPLATE)

    p = sub.add_parser("init", help="create the env file from the template (no clobber), then generate secrets")
    common(p)
    p = sub.add_parser("keys", help="fill empty @gen variables; --rotate NAME replaces one, keeping the old value as fallback")
    common(p)
    p.add_argument("--rotate", nargs="+", metavar="NAME", help="rotate these variables (old value -> NAME_FALLBACK / @fallback=)")
    p = sub.add_parser("check", help="validate the env file against the template's tags")
    common(p)
    p.add_argument("--strict", action="store_true", help="exit 1 on warnings too")
    p.add_argument("--fix", action="store_true", help="append template variables missing from the env file")
    return ap


def main(argv=None):
    a = build_parser().parse_args(argv)
    a.explicit_template = a.template is not None
    a.template = a.template or DEFAULT_TEMPLATE
    try:
        return {"init": cmd_init, "keys": cmd_keys, "check": cmd_check}[a.cmd](a)
    except EnvToolError as e:
        print("env-tool: %s" % e, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
