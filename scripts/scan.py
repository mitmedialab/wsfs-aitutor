#!/usr/bin/env python3
"""The scan that keeps student data and secrets out of this public repository.

Run it through scripts/scan.sh, which documents the modes. Standard library only,
Python 3.8 or later, so the git hooks work on any machine that can run the backend.

What it looks for, in every file of a tree and in every line a commit adds
(and, but for gitleaks, those about a line in every commit message too):

  secret       key-shaped strings: provider key prefixes, production key prefixes,
               AWS key ids, agent sign-in tokens, PEM blocks, api_key = "...",
               other credential assignments
  gitleaks     anything gitleaks finds with its default rules
  suppression  inline gitleaks allow-markers (they would silence gitleaks)
  email        any address that is not at example.com, example.edu or example.org
  phone        phone-number-shaped strings
  digits       runs of 9 or more digits, which could be student ids
  trace        names and hosts of the institutions and studies the source app served
  envfile      .env files (only .env.example is allowed)
  binary       images, video, audio, PDFs, archives, notebooks, spreadsheets, CSV,
               SQL, databases and other data files, any file with NUL bytes
               near its start, and any .json over 100 KB
  large        any file over 1 MB
  lfs          Git LFS pointers (their content is pushed outside of git, unscanned)
  submodule    gitlinks
  identity     commit author or committer emails other than GitHub noreply addresses
               and example ones

Every finding fails the scan unless scripts/scan-allow.txt lists it, with a reason.
"""

from __future__ import annotations

import fnmatch
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from typing import Dict, Iterable, Iterator, List, Optional, Sequence, Tuple

ALLOW_PATH = "scripts/scan-allow.txt"
ZERO = re.compile(r"^0+$")

# ---------------------------------------------------------------------------
# Checks on text


def _rx(pattern: str, flags: int = 0) -> "re.Pattern[str]":
    return re.compile(pattern, flags)


# (check, regex, description). Each regex runs over one line at a time.
# The patterns are written so that they do not match themselves (g[s]u rather than the
# bare word, and so on): this file passes its own scan without an exception.
TEXT_CHECKS: List[Tuple[str, "re.Pattern[str]", str]] = [
    ("secret", _rx(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9]"), "an sk- key prefix"),
    ("secret", _rx(r"[s]k_prod|[p]k_prod", re.I), "a production key prefix"),
    ("secret", _rx(r"AKIA[0-9A-Z]{16}"), "an AWS access key id"),
    ("secret", _rx(r"wsfs_agent_[A-Za-z0-9_-]{40,}"), "an agent sign-in token"),
    ("secret", _rx(r"-{5}BEGIN"), "a PEM block"),
    ("secret", _rx(r"""api_key\s*[=:]\s*['"][^'"]{8,}""", re.I), "an api_key assignment"),
    (
        "secret",
        _rx(
            r"""(?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|password|passwd)"""
            r"""['"]?\s*[=:]\s*['"][^'"\s]{8,}['"]""",
            re.I,
        ),
        "a credential assignment",
    ),
    ("suppression", _rx(r"gitleaks[:]allow", re.I), "a gitleaks allow-marker"),
    (
        "email",
        _rx(r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])"),
        "an email address",
    ),
    (
        "phone",
        _rx(r"(?<![\w.])(?:\+\d{1,3}[-. ]?)?\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}(?![\w])"),
        "a phone number",
    ),
    ("digits", _rx(r"(?<![\w.])\d{9,}(?![\w]|\.\d)"), "a long digit string"),
    (
        "trace",
        _rx(
            r"g[s]u|g[e]orgia|m[i]t\.edu|@[m]it|q[c]c|q[u]insigamond|(?<![\d.])6\.100(?!\d)|c[i]s[ _-]?3260"
            r"|a[i]tutor\.media|q[u]altrics|s[t]udent\.g[s]u|p[m]alacho|d[e]solate|p[r]g-ai-tutor",
            re.I,
        ),
        "an institutional trace",
    ),
]

# Quick rejection: a line that matches none of these cannot match any check.
PREFILTER = _rx("|".join("(?:%s)" % rx.pattern for _, rx, _ in TEXT_CHECKS if not rx.flags & re.I))
PREFILTER_I = _rx("|".join("(?:%s)" % rx.pattern for _, rx, _ in TEXT_CHECKS if rx.flags & re.I), re.I)

ALLOWED_EMAIL_DOMAINS = re.compile(r"(?:^|\.)example\.(?:com|edu|org)$", re.I)
# image@2x.png and friends: a pixel ratio, not an address.
RETINA = re.compile(r"@\d+(?:\.\d+)?x\.(?:png|jpe?g|gif|webp|svg|avif)$", re.I)
# npm integrity hashes are base64, and long ones contain every short letter sequence.
INTEGRITY = re.compile(r"sha(?:1|256|384|512)-[A-Za-z0-9+/]{16,}={0,2}")
# A UUID's last group is twelve hex digits, and often all of them are decimal:
# an identifier, not a number anybody holds. Only the digits check looks past these.
UUID = re.compile(r"(?<![0-9A-Fa-f-])[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}(?![0-9A-Fa-f-])")

ALLOWED_IDENTITY = re.compile(
    r"(?:@users\.noreply\.github\.com|^noreply@github\.com|@example\.(?:com|edu|org))$", re.I
)

# ---------------------------------------------------------------------------
# Checks on files

DATA_EXTENSIONS = {
    # images
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns", "svg", "tif", "tiff", "heic", "avif", "psd",
    # video and audio
    "mp4", "mov", "webm", "avi", "mkv", "m4v", "mp3", "wav", "ogg", "oga", "m4a", "flac", "aac",
    # documents
    "pdf", "doc", "docx", "ppt", "pptx", "odt", "odp", "rtf", "key", "pages",
    # archives
    "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar", "whl", "egg",
    # notebooks, spreadsheets and data
    "ipynb", "xls", "xlsx", "ods", "numbers", "csv", "tsv", "jsonl", "ndjson", "parquet", "feather",
    "arrow", "h5", "hdf5", "pkl", "pickle", "npy", "npz", "rdata", "rds", "sav", "dta", "har",
    "sql", "dump", "db", "sqlite", "sqlite3", "mdb", "accdb", "log",
    # mail
    "eml", "msg", "mbox",
    # key material
    "pem", "p12", "pfx", "crt", "cer", "der", "jks", "keystore", "gpg", "asc",
    # compiled code and fonts
    "wasm", "so", "dylib", "dll", "exe", "bin", "o", "a", "pyc", "class",
    "woff", "woff2", "ttf", "otf", "eot",
}
JSON_LIMIT = 100 * 1024
LARGE_LIMIT = 1024 * 1024
ENVFILE = re.compile(r"(?:^|/)\.env(?:\..+)?$|\.env$")
ENV_EXAMPLE = re.compile(r"(?:^|/)\.env\.example$")
LFS_POINTER = b"version https://git-lfs.github.com/spec/v1"

# ---------------------------------------------------------------------------


@dataclass
class Finding:
    check: str
    path: str  # repo path, or ":message" / ":identity"
    line: int  # 0 when the finding is about the whole file
    where: str  # "index", "tree <rev>", "commit <sha>", "message"
    text: str  # what matched
    context: str  # the whole line, or a description for file findings
    commit: str = ""

    def show(self, unredacted: bool) -> str:
        location = self.path + (":%d" % self.line if self.line else "")
        if unredacted or self.check in ("trace", "binary", "large", "envfile", "lfs", "submodule"):
            detail = self.text if self.line else self.context
        else:
            detail = "[%d chars hidden; rerun locally with --show]" % len(self.text)
        return "%-11s %-22s %s  %s" % (self.check, self.where[:22], location, detail)


@dataclass
class Allow:
    check: str
    path: str
    commit: str  # optional commit prefix the entry is limited to
    pattern: Optional["re.Pattern[str]"]
    blob: str
    reason: str
    lineno: int
    used: int = 0

    def matches(self, f: Finding, blob: str = "") -> bool:
        if self.check != f.check:
            return False
        if not fnmatch.fnmatchcase(f.path, self.path):
            return False
        if self.commit and not (f.commit and f.commit.startswith(self.commit)):
            return False
        if self.blob and not blob.startswith(self.blob):
            return False
        if self.pattern is not None and not self.pattern.search(f.context):
            return False
        return True


KNOWN_CHECKS = {
    "secret", "gitleaks", "suppression", "email", "phone", "digits", "trace",
    "envfile", "binary", "large", "lfs", "submodule", "identity",
}


def parse_allow(text: str) -> Tuple[List[Allow], List[str]]:
    """Each entry: check | path-glob[@commit] | pattern | reason.

    pattern is a regular expression searched in the matching line, `blob:<id-prefix>`
    to pin a file to its exact content, or `*` for any.
    """
    entries: List[Allow] = []
    errors: List[str] = []
    for n, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = [p.strip() for p in line.split(" | ")]
        if len(parts) != 4:
            errors.append("%s:%d: expected 'check | path | pattern | reason'" % (ALLOW_PATH, n))
            continue
        check, path, pattern, reason = parts
        if check not in KNOWN_CHECKS:
            errors.append("%s:%d: unknown check %r" % (ALLOW_PATH, n, check))
            continue
        if len(reason) < 12:
            errors.append("%s:%d: every exception needs a reason" % (ALLOW_PATH, n))
            continue
        commit = ""
        if "@" in path and re.fullmatch(r"[0-9a-f]{7,64}", path.rsplit("@", 1)[1]):
            path, commit = path.rsplit("@", 1)
        rx = None
        blob = ""
        if pattern.startswith("blob:"):
            blob = pattern[5:]
        elif pattern != "*":
            try:
                rx = re.compile(pattern)
            except re.error as e:
                errors.append("%s:%d: bad pattern: %s" % (ALLOW_PATH, n, e))
                continue
        entries.append(Allow(check, path, commit, rx, blob, reason, n))
    return entries, errors


# ---------------------------------------------------------------------------
# git plumbing


def git(*args: str, input: Optional[bytes] = None, check: bool = True) -> bytes:
    p = subprocess.run(
        ["git", "-c", "core.quotePath=false", *args],
        input=input,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if check and p.returncode != 0:
        raise SystemExit("scan: git %s failed:\n%s" % (" ".join(args), p.stderr.decode(errors="replace")))
    return p.stdout


def unquote(path: str) -> str:
    if path.startswith('"') and path.endswith('"'):
        return path[1:-1].encode("latin-1", "backslashreplace").decode("unicode_escape").encode("latin-1").decode("utf-8", "replace")
    return path


class Blobs:
    """Reads blobs through one `git cat-file --batch` process."""

    def __init__(self) -> None:
        self.p = subprocess.Popen(
            ["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE
        )

    def read(self, oid: str) -> bytes:
        assert self.p.stdin and self.p.stdout
        self.p.stdin.write(oid.encode() + b"\n")
        self.p.stdin.flush()
        header = self.p.stdout.readline().split()
        if len(header) < 3 or header[1] == b"missing":
            raise SystemExit("scan: cannot read object %s" % oid)
        size = int(header[2])
        data = self.p.stdout.read(size)
        self.p.stdout.read(1)
        return data

    def close(self) -> None:
        if self.p.stdin:
            self.p.stdin.close()
        self.p.wait()


# ---------------------------------------------------------------------------
# The checks themselves


def scan_line(path: str, lineno: int, line: str, where: str, commit: str = "") -> Iterator[Finding]:
    clean = INTEGRITY.sub("sha-integrity", line)
    if not PREFILTER.search(clean) and not PREFILTER_I.search(clean):
        return
    uuids = [m.span() for m in UUID.finditer(clean)] if "-" in clean else []
    for check, rx, _ in TEXT_CHECKS:
        for m in rx.finditer(clean):
            text = m.group(0)
            if check == "digits" and any(a <= m.start() and m.end() <= b for a, b in uuids):
                continue
            if check == "email":
                domain = text.rsplit("@", 1)[1]
                if ALLOWED_EMAIL_DOMAINS.search(domain) or RETINA.search(text):
                    continue
            yield Finding(check, path, lineno, where, text, line.strip()[:400], commit)


def is_binary(data: bytes) -> bool:
    return b"\0" in data[:8000]


def scan_file(path: str, mode: str, oid: str, data: Optional[bytes], where: str, commit: str = "") -> Iterator[Finding]:
    """Checks on the file as a whole."""
    if mode == "160000":
        yield Finding("submodule", path, 0, where, oid, "a submodule (gitlink)", commit)
        return
    assert data is not None
    name = path.rsplit("/", 1)[-1]
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ENVFILE.search(path) and not ENV_EXAMPLE.search(path):
        yield Finding("envfile", path, 0, where, name, "an environment file", commit)
    if data.startswith(LFS_POINTER):
        yield Finding("lfs", path, 0, where, name, "a Git LFS pointer", commit)
    size = len(data)
    if ext in DATA_EXTENSIONS:
        yield Finding("binary", path, 0, where, name, "a .%s file (%d bytes)" % (ext, size), commit)
    elif is_binary(data):
        yield Finding("binary", path, 0, where, name, "a binary file (%d bytes)" % size, commit)
    elif ext == "json" and size > JSON_LIMIT:
        yield Finding("binary", path, 0, where, name, "a .json over 100 KB (%d bytes)" % size, commit)
    if size > LARGE_LIMIT:
        yield Finding("large", path, 0, where, name, "a file over 1 MB (%d bytes)" % size, commit)


def scan_text(path: str, data: bytes, where: str, commit: str = "") -> Iterator[Finding]:
    text = data.decode("utf-8", "replace")
    for n, line in enumerate(text.splitlines(), 1):
        yield from scan_line(path, n, line, where, commit)


# ---------------------------------------------------------------------------
# gitleaks


def gitleaks(args: Sequence[str], tmp: str) -> List[dict]:
    if shutil.which("gitleaks") is None:
        raise SystemExit("scan: gitleaks is not installed (https://github.com/gitleaks/gitleaks#installing)")
    config = os.path.join(tmp, "gitleaks.toml")
    with open(config, "w") as f:
        # Always the default rules: a committed .gitleaks.toml must not weaken the scan.
        f.write("[extend]\nuseDefault = true\n")
    ignore_dir = os.path.join(tmp, "no-ignores")
    os.makedirs(ignore_dir, exist_ok=True)
    report = os.path.join(tmp, "gitleaks-report.json")
    env = {k: v for k, v in os.environ.items() if not k.startswith("GITLEAKS_")}
    cmd = [
        "gitleaks", *args,
        "--config", config,
        "--gitleaks-ignore-path", ignore_dir,
        "--ignore-gitleaks-allow",
        "--no-banner", "--redact", "--exit-code", "0",
        "--report-format", "json", "--report-path", report,
        "--log-level", "error",
    ]
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    if p.returncode != 0:
        raise SystemExit("scan: gitleaks failed:\n" + p.stderr.decode(errors="replace"))
    with open(report) as f:
        return json.load(f) or []


def gitleaks_findings(results: List[dict], where: str, strip: str = "") -> Iterator[Finding]:
    for r in results:
        path = r.get("File", "")
        if strip and path.startswith(strip):
            path = path[len(strip):].lstrip("/")
        commit = r.get("Commit", "") or ""
        yield Finding(
            "gitleaks", path, int(r.get("StartLine") or 0) or 1,
            ("commit " + commit[:10]) if commit else where,
            r.get("RuleID", ""), r.get("RuleID", ""), commit,
        )


# ---------------------------------------------------------------------------
# Sources: a tree (or the index), and a set of commits


def tree_entries(rev: Optional[str]) -> List[Tuple[str, str, str]]:
    """(mode, oid, path) for every file of the index (rev None) or of a tree."""
    out: List[Tuple[str, str, str]] = []
    if rev is None:
        raw = git("ls-files", "-s", "-z")
        for rec in raw.split(b"\0"):
            if not rec:
                continue
            meta, path = rec.split(b"\t", 1)
            mode, oid, _stage = meta.decode().split()
            out.append((mode, oid, path.decode("utf-8", "replace")))
    else:
        raw = git("ls-tree", "-r", "-z", "--full-tree", rev)
        for rec in raw.split(b"\0"):
            if not rec:
                continue
            meta, path = rec.split(b"\t", 1)
            mode, _type, oid = meta.decode().split()
            out.append((mode, oid, path.decode("utf-8", "replace")))
    return out


def scan_tree(rev: Optional[str], tmp: str) -> Tuple[List[Finding], Dict[Tuple[str, str], str]]:
    """Every file in the index (rev None) or in the tree at rev, plus gitleaks over a copy."""
    where = "index" if rev is None else "tree " + rev[:12]
    findings: List[Finding] = []
    blobs_of: Dict[Tuple[str, str], str] = {}
    export = os.path.join(tmp, "tree")
    os.makedirs(export, exist_ok=True)
    blobs = Blobs()
    try:
        for mode, oid, path in tree_entries(rev):
            blobs_of[(path, "")] = oid
            if mode == "160000":
                findings.extend(scan_file(path, mode, oid, None, where))
                continue
            data = blobs.read(oid)
            findings.extend(scan_file(path, mode, oid, data, where))
            if not is_binary(data):
                findings.extend(scan_text(path, data, where))
            # gitleaks scans a copy of exactly what git holds; symlinks become files of their target.
            dest = os.path.join(export, path)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as f:
                f.write(data)
    finally:
        blobs.close()
    findings.extend(gitleaks_findings(gitleaks(["dir", export], tmp), where, strip=export))
    return findings, blobs_of


def commits_of(revargs: Sequence[str]) -> List[str]:
    return git("rev-list", *revargs).decode().split()


def scan_commits(revargs: Sequence[str], tmp: str) -> Tuple[List[Finding], Dict[Tuple[str, str], str]]:
    """Every commit selected by `git log <revargs>`: messages, identities, added lines, new files."""
    findings: List[Finding] = []
    blobs_of: Dict[Tuple[str, str], str] = {}
    if not commits_of(revargs):
        return findings, blobs_of

    # Messages and identities.
    raw = git("log", "--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x1e", *revargs)
    for rec in raw.decode("utf-8", "replace").split("\x1e"):
        rec = rec.lstrip("\n")
        if not rec:
            continue
        sha, an, ae, cn, ce, body = rec.split("\0", 5)
        where = "commit " + sha[:10]
        for who, name, email in (("author", an, ae), ("committer", cn, ce)):
            if not ALLOWED_IDENTITY.search(email):
                findings.append(Finding("identity", ":identity", 0, where, email, "%s %s <%s>" % (who, name, email), sha))
        for n, line in enumerate(body.splitlines(), 1):
            findings.extend(scan_line(":message", n, line, where, sha))

    # Files each commit adds or changes: whole-file checks, and which blobs are binary.
    binary_blobs = set()
    raw = git(
        "log", "--raw", "--no-renames", "--no-abbrev", "--diff-merges=first-parent",
        "--format=%x1fcommit %H", *revargs,
    )
    todo: List[Tuple[str, str, str, str]] = []
    sha = ""
    for line in raw.decode("utf-8", "replace").splitlines():
        if line.startswith("\x1fcommit "):
            sha = line.split()[1]
        elif line.startswith(":"):
            meta, path = line.split("\t", 1)
            _old_mode, new_mode, _old, new, status = meta[1:].split()
            if status[0] in "D" or ZERO.match(new):
                continue
            todo.append((sha, new_mode, new, unquote(path)))
    blobs = Blobs()
    seen = set()
    try:
        for sha, mode, oid, path in todo:
            blobs_of[(path, sha)] = oid
            if (path, oid) in seen:
                continue
            seen.add((path, oid))
            where = "commit " + sha[:10]
            if mode == "160000":
                findings.extend(scan_file(path, mode, oid, None, where, sha))
                continue
            data = blobs.read(oid)
            if is_binary(data):
                binary_blobs.add(oid)
            findings.extend(scan_file(path, mode, oid, data, where, sha))
    finally:
        blobs.close()

    # Every added line, with .gitattributes unable to hide anything as "binary".
    proc = subprocess.Popen(
        [
            "git", "-c", "core.quotePath=false", "log", "-p", "-U0", "--text", "--full-index",
            "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
            "--diff-merges=first-parent", "--format=%x1fcommit %H", *revargs,
        ],
        stdout=subprocess.PIPE,
    )
    assert proc.stdout
    sha = path = ""
    skip = False
    old_left = new_left = 0
    lineno = 0
    in_header = False
    for rawline in proc.stdout:
        line = rawline.decode("utf-8", "replace").rstrip("\n")
        if old_left or new_left:
            if line.startswith("+"):
                new_left -= 1
                if not skip:
                    findings.extend(scan_line(path, lineno, line[1:], "commit " + sha[:10], sha))
                lineno += 1
            elif line.startswith("-"):
                old_left -= 1
            # "\ No newline at end of file" needs no counting
            continue
        if line.startswith("\x1fcommit "):
            sha = line.split()[1]
            in_header = False
        elif line.startswith("diff --git "):
            in_header = True
            path = ""
            skip = False
        elif in_header and line.startswith("index "):
            new_oid = line.split()[1].split("..")[1]
            skip = new_oid in binary_blobs
        elif in_header and line.startswith("+++ "):
            target = line[4:]
            path = "" if target == "/dev/null" else unquote(target)[2:]
        elif line.startswith("@@ "):
            in_header = False
            m = re.match(r"@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", line)
            if not m:
                raise SystemExit("scan: cannot parse hunk header %r" % line)
            old_left = int(m.group(1)) if m.group(1) is not None else 1
            lineno = int(m.group(2))
            new_left = int(m.group(3)) if m.group(3) is not None else 1
    if proc.wait() != 0:
        raise SystemExit("scan: git log -p failed")

    log_opts = " ".join(revargs)
    findings.extend(gitleaks_findings(gitleaks(["git", "--log-opts", log_opts, "."], tmp), "history"))
    return findings, blobs_of


# ---------------------------------------------------------------------------
# Reporting


def judge(
    findings: List[Finding], blobs_of: Dict[Tuple[str, str], str], allow: List[Allow]
) -> Tuple[List[Finding], List[Tuple[Finding, Allow]]]:
    failed: List[Finding] = []
    allowed: List[Tuple[Finding, Allow]] = []
    for f in findings:
        blob = blobs_of.get((f.path, f.commit), "") or blobs_of.get((f.path, ""), "")
        hit = next((a for a in allow if a.matches(f, blob)), None)
        if hit:
            hit.used += 1
            allowed.append((f, hit))
        else:
            failed.append(f)
    return failed, allowed


def dedupe(findings: Iterable[Finding]) -> List[Finding]:
    seen = set()
    out = []
    for f in findings:
        key = (f.check, f.path, f.line, f.where, f.text)
        if key not in seen:
            seen.add(key)
            out.append(f)
    return out


def allow_text(rev: Optional[str]) -> str:
    spec = (":" + ALLOW_PATH) if rev is None else (rev + ":" + ALLOW_PATH)
    out = git("show", spec, check=False)
    if not out and rev is not None:
        return ""
    return out.decode("utf-8", "replace")


def run(
    label: str,
    tree_rev: Optional[str],
    revargs: Optional[Sequence[str]],
    allow_from: Optional[str],
    opts: Dict[str, bool],
    with_tree: bool = True,
) -> bool:
    allow, errors = parse_allow(allow_text(allow_from))
    for e in errors:
        print("scan: " + e, file=sys.stderr)
    tmp = tempfile.mkdtemp(prefix="wsfs-scan-")
    try:
        findings: List[Finding] = []
        blobs_of: Dict[Tuple[str, str], str] = {}
        if revargs is not None:
            fs, bs = scan_commits(revargs, tmp)
            findings += fs
            blobs_of.update(bs)
        if with_tree:
            fs, bs = scan_tree(tree_rev, os.path.join(tmp, "t"))
            findings += fs
            blobs_of.update(bs)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    findings = dedupe(findings)
    failed, allowed = judge(findings, blobs_of, allow)
    show = opts.get("show", False)
    for f in failed:
        print("FAIL  " + f.show(show))
    if opts.get("report"):
        for f, a in allowed:
            print("ok    %s   <- %s:%d %s" % (f.show(show), ALLOW_PATH, a.lineno, a.reason))
        for a in allow:
            if not a.used:
                print("unused  %s:%d %s | %s" % (ALLOW_PATH, a.lineno, a.check, a.path))
    ncommits = len(commits_of(revargs)) if revargs is not None else 0
    print(
        "scan %s: %d finding(s), %d allowed by %s, %d failing%s"
        % (
            label, len(findings), len(allowed), ALLOW_PATH, len(failed),
            (" (%d commit(s) scanned)" % ncommits) if revargs is not None else "",
        )
    )
    return not failed and not errors


USAGE = """usage: scripts/scan.sh <mode> [--show] [--report]

modes:
  staged               the index, as the next commit will hold it (the pre-commit hook)
  message <file>       a commit message (the commit-msg hook)
  tree [<rev>]         every file at <rev>, HEAD by default
  commits <rev-args>   every commit `git log <rev-args>` selects, e.g. origin/main..HEAD
  history              every commit reachable from any ref, and HEAD's tree
  push <remote>        the pre-push hook: every commit being pushed, and each pushed tip

  --show    print what matched instead of hiding it (local use only: never in CI logs)
  --report  also list the findings scan-allow.txt allows, and entries nothing used
"""


def main(argv: List[str]) -> int:
    opts = {"show": "--show" in argv, "report": "--report" in argv}
    args = [a for a in argv if a not in ("--show", "--report")]
    if not args:
        print(USAGE, file=sys.stderr)
        return 2
    os.chdir(git("rev-parse", "--show-toplevel").decode().strip())
    mode, rest = args[0], args[1:]
    has_head = bool(git("rev-parse", "--verify", "-q", "HEAD", check=False).strip())

    if mode == "staged":
        return 0 if run("of the index", None, None, None, opts) else 1

    if mode == "message":
        if len(rest) != 1:
            print(USAGE, file=sys.stderr)
            return 2
        allow, errors = parse_allow(allow_text(None))
        with open(rest[0], encoding="utf-8", errors="replace") as f:
            lines = [l for l in f.read().splitlines() if not l.startswith("#")]
        findings: List[Finding] = []
        for n, line in enumerate(lines, 1):
            findings.extend(scan_line(":message", n, line, "message"))
        failed, _ = judge(findings, {}, allow)
        for f in failed:
            print("FAIL  " + f.show(opts["show"]))
        print("scan of the commit message: %d failing" % len(failed))
        return 0 if not failed and not errors else 1

    if mode == "tree":
        rev = git("rev-parse", "--verify", (rest or ["HEAD"])[0] + "^{commit}").decode().strip()
        return 0 if run("of tree " + rev[:12], rev, None, rev, opts) else 1

    if mode == "commits":
        if not rest:
            print(USAGE, file=sys.stderr)
            return 2
        return 0 if run("of commits " + " ".join(rest), None, rest, "HEAD" if has_head else None, opts, with_tree=False) else 1

    if mode == "history":
        if not has_head:
            print("scan: no commits yet")
            return 0
        return 0 if run("of all history", "HEAD", ["--all"], "HEAD", opts) else 1

    if mode == "push":
        remote = rest[0] if rest else "origin"
        ok = True
        for line in sys.stdin.read().splitlines():
            parts = line.split()
            if len(parts) != 4:
                continue
            _local_ref, local, remote_ref, remote_sha = parts
            if ZERO.match(local):
                continue  # deleting a ref publishes nothing
            exists = (
                not ZERO.match(remote_sha)
                and subprocess.run(
                    ["git", "cat-file", "-e", remote_sha + "^{commit}"], stderr=subprocess.DEVNULL
                ).returncode
                == 0
            )
            revargs = [remote_sha + ".." + local] if exists else [local, "--not", "--remotes=" + remote]
            label = "of the push to %s %s" % (remote, remote_ref)
            ok = run(label, local, revargs, local, opts) and ok
        return 0 if ok else 1

    print(USAGE, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
