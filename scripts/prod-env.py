#!/usr/bin/env python3
"""Production env file front end: scripts/env-tool.py plus what this stack needs.

env-tool.py (vendored from the workspace, never edited here) keeps its `# @...`
tags as trailing comments in the env file it writes. That is not safe here: the
application services load the file with Compose `format: raw`, which makes a
trailing comment part of the VALUE, and Compose reads a blank `NAME=  # note` as
the value "# note", so the `${NAME:?}` guards would not fire. So this wrapper
strips the tag comments (and the `""` of a still-blank value, which raw mode would
pass on literally) after every write (`check` reads the tags from
.env.production.example), and `check` rejects any inline comment that is left.

Usage: scripts/prod-env.py {init|keys|check|rotate NAME...} [--env FILE]
       `check` also accepts --strict and --fix.

Secret values are never printed. Python 3.8+, stdlib only.
"""
import argparse
import importlib.util
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATE = os.path.join(os.path.dirname(HERE), ".env.production.example")

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("env_tool", os.path.join(HERE, "env-tool.py"))
env_tool = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(env_tool)

INLINE_COMMENT_RE = re.compile(r"\s+#|#\s*@")


def strip_tags(path):
    """Remove trailing tag comments, writing blank values as a bare `NAME=`."""
    env = env_tool.EnvFile.read(path)
    changed = False
    for i, line in enumerate(env.lines):
        if line.key and line.tags:
            value = line.valraw if line.value else ""
            env.lines[i] = env_tool.Line(line.head + value + line.eol)
            changed = True
    if changed:
        env_tool.write_atomic(path, env.render())


def inline_comments(path):
    env = env_tool.EnvFile.read(path)
    return [l.key for l in env.lines if l.key and INLINE_COMMENT_RE.match(l.tail)]


def legacy_object_store_only(path):
    """True when MINIO_ROOT_* is in use and the S3_* names are not both set.

    Compose still falls back to the MinIO names. Generating S3_* now would take
    precedence over them, and Garage crash-loops on a changed secret for a key id.
    """
    env = env_tool.EnvFile.read(path)
    legacy = env.get("MINIO_ROOT_USER") or env.get("MINIO_ROOT_PASSWORD")
    return bool(legacy) and not (env.get("S3_ACCESS_KEY_ID") and env.get("S3_SECRET_ACCESS_KEY"))


def main(argv=None):
    ap = argparse.ArgumentParser(prog="prod-env.py", description=__doc__.split("\n\n")[0])
    ap.add_argument("command", choices=("init", "keys", "check", "rotate"))
    ap.add_argument("names", nargs="*", metavar="NAME", help="variables to rotate")
    ap.add_argument("--env", default=".env.production")
    ap.add_argument("--strict", action="store_true", help="check: exit 1 on warnings too")
    ap.add_argument("--fix", action="store_true", help="check: append missing template variables")
    a = ap.parse_args(argv)
    if (a.command == "rotate") != bool(a.names):
        ap.error("rotate takes at least one NAME; the other commands take none")
    common = ["--env", a.env, "--template", TEMPLATE]

    try:
        if a.command == "init":
            if os.path.exists(a.env):
                print("%s already exists; not changed" % a.env)
                return 0
            status = env_tool.main(["init"] + common)
            if status == 0:
                strip_tags(a.env)
            return status

        if a.command in ("keys", "rotate"):
            if legacy_object_store_only(a.env):
                print(
                    "ERROR %s sets MINIO_ROOT_USER/MINIO_ROOT_PASSWORD but not both of "
                    "S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.\nNothing was changed. Copy your "
                    "existing credentials to the S3_* names first (do not generate new ones); "
                    "see docs/deploy/migrate-from-minio.md." % a.env,
                    file=sys.stderr,
                )
                return 1
            rotate = ["--rotate"] + a.names if a.names else []
            status = env_tool.main(["keys"] + common + rotate)
            if status == 0:
                strip_tags(a.env)
            return status

        flags = [f for f, on in (("--strict", a.strict), ("--fix", a.fix)) if on]
        status = env_tool.main(["check"] + common + flags)
        if not os.path.exists(a.env):
            return status
        if a.fix:
            strip_tags(a.env)
        bad = inline_comments(a.env)
        for key in bad:
            print(
                "ERROR %s: inline comment (it becomes part of the value; move it to its own line)"
                % key
            )
        return status or (1 if bad else 0)
    except env_tool.EnvToolError as e:
        print("prod-env: %s" % e, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
