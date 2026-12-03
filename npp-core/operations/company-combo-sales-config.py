#!/usr/bin/env python3
"""Change only the Company combo sales runtime setting; never print secrets."""
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

KEY = b"NPP_COMPANY_COMBO_SALES_ENABLED"
ENV = Path("/etc/npp/company.env")
CURRENT = Path("/srv/npp/company/current")
SERVICE = "npp-company-api.service"
ASSIGNMENT = re.compile(rb"^[ \t]*" + KEY + rb"[ \t]*=")
VALID = re.compile(rb"^[ \t]*" + KEY + rb"[ \t]*=[ \t]*(?:true|false|\"(?:true|false)\"|'(?:true|false)')[ \t]*\r?$")


def change_flag(original, desired):
    if desired not in ("true", "false"):
        raise ValueError("invalid desired state")
    lines = original.split(b"\n")
    matches = [i for i, line in enumerate(lines) if ASSIGNMENT.match(line)]
    if len(matches) > 1 or any(not VALID.fullmatch(lines[i]) for i in matches):
        raise ValueError("ambiguous existing flag")
    assignment = KEY + b"=" + desired.encode("ascii")
    if matches:
        i = matches[0]
        lines[i] = assignment + (b"\r" if lines[i].endswith(b"\r") else b"")
        return b"\n".join(lines)
    return original + (b"" if not original or original.endswith(b"\n") else b"\n") + assignment + b"\n"


def run(*args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def atomic_write(content, metadata):
    fd, name = tempfile.mkstemp(prefix=".company-combo-config-", dir=ENV.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fchown(stream.fileno(), metadata.st_uid, metadata.st_gid)
            os.fchmod(stream.fileno(), stat.S_IMODE(metadata.st_mode))
            os.fsync(stream.fileno())
        os.replace(name, ENV)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def assert_release(sha):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("invalid release SHA")
    if CURRENT.resolve(strict=True) != Path("/srv/npp/company/releases") / sha:
        raise RuntimeError("active release changed")
    if not (CURRENT / "npp-core/api/src/services/company-combo-policy.js").is_file():
        raise RuntimeError("active release lacks combo capability")


def running_environment():
    run("systemctl", "is-active", "--quiet", SERVICE)
    pid = subprocess.check_output(
        ("systemctl", "show", "--property=MainPID", "--value", SERVICE), text=True,
    ).strip()
    if not pid.isdigit() or int(pid) < 2:
        raise RuntimeError("service has no main process")
    entries = Path("/proc", pid, "environ").read_bytes().split(b"\0")
    env = dict(entry.split(b"=", 1) for entry in entries if b"=" in entry)
    port = int(env.get(b"PORT", b"0"))
    if not 1024 <= port <= 65535:
        raise RuntimeError("invalid service port")
    return env.get(KEY), env.get(b"NODE_ENV"), port


def smoke(sha, desired=None):
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        try:
            assert_release(sha)
            value, node_env, port = running_environment()
            if node_env != b"production" or (desired is not None and value != desired):
                raise RuntimeError("runtime flag not applied")
            for path in ("/health/live", "/health/ready"):
                with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as response:
                    if response.status != 200:
                        raise RuntimeError("health check failed")
            return
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            time.sleep(3)
    raise RuntimeError("Company API smoke failed")


def configure(sha, desired):
    assert_release(sha)
    metadata = ENV.lstat()
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != 0 or metadata.st_mode & 0o007:
        raise RuntimeError("unexpected environment file permissions")
    original = ENV.read_bytes()
    updated = change_flag(original, desired)
    smoke(sha)
    value, _, _ = running_environment()
    if updated != original or value != desired.encode("ascii"):
        assert_release(sha)
        if ENV.read_bytes() != original:
            raise RuntimeError("environment changed concurrently")
        try:
            atomic_write(updated, metadata)
            run("systemctl", "restart", SERVICE)
            smoke(sha, desired.encode("ascii"))
        except BaseException:
            if ENV.read_bytes() == updated:
                atomic_write(original, metadata)
                run("systemctl", "restart", SERVICE)
                smoke(sha)
                print("COMBO_CONFIG_ROLLBACK=PASS")
            raise
    print(f"COMPANY_COMBO_SALES={desired}\nACTIVE_RELEASE={sha}\nHEALTH_LIVE=PASS\nHEALTH_READY=PASS")


class ConfigTests(unittest.TestCase):
    def test_company_environment_writers_share_job_lock(self):
        repo = Path(__file__).resolve().parents[2]
        workflows = repo / ".github" / "workflows"
        for filename in (
            "company-combo-sales-config-manual.yml",
            "company-product-image-r2-config-manual.yml",
            "vps-company-backend-manual.yml",
        ):
            text = (workflows / filename).read_text()
            with self.subTest(workflow=filename):
                self.assertIn(
                    "\n    concurrency:\n      group: vps-production-db-migration\n"
                    "      cancel-in-progress: false\n",
                    text,
                )
                self.assertNotRegex(text, r"(?m)^concurrency:")

    def test_add_preserves_other_bytes(self):
        before = b"# config\nOTHER='keep exactly'\n"
        self.assertEqual(change_flag(before, "true"), before + KEY + b"=true\n")

    def test_replace_only_flag(self):
        before = b"OTHER=x\n" + KEY + b"=\"false\"\nLAST=y\n"
        self.assertEqual(change_flag(before, "true"), b"OTHER=x\n" + KEY + b"=true\nLAST=y\n")
        self.assertEqual(change_flag(change_flag(before, "true"), "false"), b"OTHER=x\n" + KEY + b"=false\nLAST=y\n")

    def test_duplicate_and_invalid_rejected(self):
        for before in (KEY + b"=true\n" + KEY + b"=false\n", KEY + b"=invalid\n"):
            with self.assertRaises(ValueError):
                change_flag(before, "true")

    def test_idempotent_and_no_final_newline(self):
        before = KEY + b"=true\n"
        self.assertEqual(change_flag(before, "true"), before)
        self.assertEqual(change_flag(b"OTHER=x", "false"), b"OTHER=x\n" + KEY + b"=false\n")


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        unittest.main(argv=[sys.argv[0]])
    elif len(sys.argv) == 3 and os.geteuid() == 0:
        try:
            configure(*sys.argv[1:])
        except BaseException:
            print("COMPANY_COMBO_CONFIG_FAILED", file=sys.stderr)
            sys.exit(1)
    else:
        sys.exit("invalid invocation")
