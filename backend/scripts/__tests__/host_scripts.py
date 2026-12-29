"""The scripts an operator runs on the production host (`backend/cli/`), where
one that goes on after something failed loses people's work, or tells nobody.

Each runs as it is, with `docker` and `curl` stood in for: a fake notes how it
was called, and answers as the test says. What they do to a real host is
`.github/workflows/deploy.yml`'s to try.
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import shutil
import subprocess
from datetime import UTC, datetime
from pathlib import Path

import pytest

CLI = Path(__file__).parents[2] / "cli"
DOCUMENTS = CLI.parents[1] / "hocuspocus" / "src" / "documents.ts"
"""Where the documents' host says what `/health` answers."""


class _Host:
    """A checkout of its own, whose `docker` and `curl` are scripts here."""

    def __init__(self, root: Path) -> None:
        self.root, self.backups = root, root / "backups"
        self.backups.mkdir()
        _ = shutil.copytree(CLI, root / "backend" / "cli")
        self.env = {
            "PATH": f"{root / 'bin'}:{os.environ['PATH']}",
            "HOME": str(root),
            "BACKUP_DIR": str(self.backups),
        }
        self.program("git", f"echo {root}")
        self.program("docker", "exit 1")

    def program(self, name: str, does: str) -> None:
        """Stand in for a program: note its arguments, then do this."""
        at = self.root / "bin" / name
        at.parent.mkdir(exist_ok=True)
        _ = at.write_text(f'#!/bin/bash\necho "$*" >> {self.root}/{name}.calls\n{does}\n')
        at.chmod(0o755)

    def calls(self, name: str) -> str:
        noted = self.root / f"{name}.calls"
        return noted.read_text() if noted.exists() else ""

    def run(self, *command: str, **env: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            command, cwd=self.root, env=self.env | env, capture_output=True, text=True, errors="replace", timeout=60
        )

    def script(self, name: str, *args: str, **env: str) -> subprocess.CompletedProcess[str]:
        return self.run(str(self.root / "backend" / "cli" / name), *args, **env)


@pytest.fixture
def host(tmp_path: Path) -> _Host:
    return _Host(tmp_path)


def test_an_alert_that_reached_nobody_is_said_again_at_the_next_run(host: _Host):
    """And one that did is not, for six hours."""
    to = {"ALERT_WEBHOOK_URL": "https://hooks.example.edu/x"}

    def told() -> int:
        return host.calls("curl").count("hooks.example.edu")

    def curl(reaches_the_hook: bool) -> None:
        exits = 0 if reaches_the_hook else 6
        host.program("curl", f'case "$*" in *hooks*) cat >/dev/null; exit {exits} ;; esac; exit 7')

    curl(reaches_the_hook=False)
    assert host.script("alert.sh", **to).returncode == 1
    assert host.script("alert.sh", **to).returncode == 1
    assert told() == 2
    curl(reaches_the_hook=True)
    for _ in range(3):
        assert host.script("alert.sh", **to).returncode == 1
    assert told() == 3


@pytest.mark.parametrize(
    "says, told",
    [
        ("3 2 0 0 well 0 0 0 0 4 0 0", None),
        ("3 2 1 119 well 1 119 1 119 4 1 119", None),
        ("3 2 2 400 owed 0 0 0 0 4 0 0", "not been able to store 2 open files for 400 seconds"),
        ("3 2 0 0 well 1 130 2 150 4 0 0", "2 files have waited 150 seconds"),
        ("0 0 0 0 well 0 0 0 0 4 1 130", "1 files hold something typed after characters"),
        ("3 2 0 0 backend-refuses 0 0 0 0 9 0 0", "different values of HOCUSPOCUS_SECRET"),
        ("0 0 0 0 backend-silent 0 0 0 0 3 0 0", None),
        ("3 2 0 0 backend-silent 0 0 0 0 95 0 0", "not answered the documents' host for 95 seconds"),
    ],
)
def test_somebody_is_told_what_the_documents_host_says_is_wrong(host: _Host, says: str, told: str | None):
    """Not of what is typed this second."""
    host.program("curl", "exit 7")
    host.program("docker", f'case "$*" in "exec wsfs-aitutor-hocuspocus"*) echo {says} ;; *) exit 1 ;; esac')
    said = host.script("alert.sh").stderr
    of_it = [line for line in said.splitlines() if "documents' host" in line]
    assert len(of_it) == (0 if told is None else 1) and (told or "") in "".join(of_it)


def test_what_the_documents_host_owes_is_shown(host: _Host):
    host.program("docker", 'case "$*" in "exec wsfs-aitutor-hocuspocus"*) echo 3 2 4 5 owed 6 7 8 9 1 11 312 ;; esac')
    said = host.script("health.sh", "1").stdout
    for part in ("4 not yet stored (the oldest for 5 s)", "6 with a write from outside not yet merged (7 s)"):
        assert part in said
    for part in ("8 waiting at the backend (9 s)", "11 missing earlier characters (312 s)", "IT IS NOT WELL: owed"):
        assert part in said


@pytest.mark.skipif(not DOCUMENTS.is_file(), reason="the host is not here (the test image holds the backend alone)")
def test_every_number_the_scripts_read_is_one_the_documents_host_gives():
    """By its name: one that the host calls something else would read as 0."""
    asked = (CLI / "host.sh").read_text().split("documents_say() {")[1].split("}\n")[0]
    given = DOCUMENTS.read_text().split("export type Health = {")[1]
    names = set(re.findall(r"said\.(\w+)", asked))
    assert len(names) == 12
    assert names <= set(re.findall(r"^  (\w+): ", given.split("\n};")[0], re.M))


def test_a_sample_is_one_line_with_the_memory_of_the_backend_and_of_the_documents_host(host: _Host):
    """Also when one of them is not there."""
    host.program(
        "docker",
        """case "$*" in
            "stats "*wsfs-aitutor-hocuspocus) echo 90MiB cpu 1% ;;
            "inspect "*wsfs-aitutor-hocuspocus) echo running ;;
            "stats "*|"inspect "*) exit 1 ;;
        esac""",
    )
    for _ in range(2):
        done = host.script("health.sh", "--sample", HEALTH_SAMPLES=str(host.root / "samples"))
        assert done.returncode == 0, done.stderr
    lines = (host.root / "samples").read_text().splitlines()
    assert len(lines) == 2
    said = lines[0].split(" ", 1)[1]
    assert said == "wsfs-aitutor-backend down | MISSING; wsfs-aitutor-hocuspocus 90MiB cpu 1% | running"


@pytest.mark.parametrize("answers, says", [("exit 2", "can't be told"), ("echo ab", "1 stored files"), ("exit 0", "")])
def test_the_nightly_check_says_when_it_could_not_look(host: _Host, answers: str, says: str):
    host.program("curl", "exit 7")
    host.program("docker", f'case "$*" in *wsfs_blob_content*) {answers} ;; *) exit 1 ;; esac')
    said = [line for line in host.script("alert.sh", "--nightly").stderr.splitlines() if "stored file" in line]
    assert (len(said) == 1 and says in said[0]) if says else not said


def test_what_a_webhook_is_sent_is_json_whatever_the_message_quotes(host: _Host):
    """A line cut in the middle of a character, a terminal's colors."""
    host.program("curl", f"cat > {host.root}/sent")
    said = "a \\ and \"b\"\\n\\x1b[31mred\\r\\tc \\xe2\\x80"
    done = host.run(
        "bash", "-c", f"BACKEND_DIR=/nowhere; source {CLI}/host.sh; notify \"$(printf '{said}')\"",
        ALERT_WEBHOOK_URL="https://hooks.example.edu/x",
    )
    assert done.returncode == 0, done.stderr
    text = json.loads((host.root / "sent").read_bytes())["text"]
    assert text.split(": ", 1)[1] == 'a \\ and "b"\n[31mred c '


# What `docker` answers restore.sh and prod.sh with, on a host whose database is
# there: each `$*` is one call. `BROKEN` is what the app's own database says no to.
DOCKER = """
case "$*" in
    *"pg_restore --file=/dev/null"*) cat >/dev/null ;;
    *"pg_restore --list"*) cat >/dev/null; echo "1; 0 0 TABLE DATA public alembic_version postgres" ;;
    *pg_dump*) {dump} ;;
    *"-d postgres "*to_regclass*) {ask} ;;
    *"-d wsfs_restoring "*count*) echo 3 ;;
    "ps "*) ;;
    *) cat >/dev/null 2>&1 </dev/null ;;
esac
"""


def _restore(host: _Host, *options: str, settings: str = "") -> subprocess.CompletedProcess[str]:
    dump = host.root / "a.dump"
    _ = dump.write_text("a dump")
    _ = (host.root / "backend" / ".env").write_text(settings)
    return host.script("restore.sh", str(dump), "--yes", *options)


def test_restoring_over_a_database_that_cannot_be_read_keeps_it(host: _Host):
    """A damaged one, which is what one restores a backup for. It was taken for
    an empty one: not dumped, not said, and dropped."""
    host.program("docker", DOCKER.format(ask="exit 2", dump="exit 1"))
    done = _restore(host)
    assert done.returncode == 0, done.stderr
    assert "drop database wsfs_replaced" not in host.calls("docker")
    assert "it is kept beside the new one, as wsfs_replaced_" in done.stderr


def test_restoring_on_a_new_host_leaves_no_second_database(host: _Host):
    host.program("docker", DOCKER.format(ask="exit 0", dump="exit 1"))
    done = _restore(host)
    assert done.returncode == 0, done.stderr
    assert "drop database wsfs_replaced" in host.calls("docker")


def test_the_documents_host_is_stopped_before_another_database_takes_the_place_of_its_own(host: _Host):
    """It would go on from what it remembers of the one before."""
    host.program("docker", DOCKER.format(ask="exit 0", dump="exit 1").replace('"ps "*) ;;', '"ps "*) echo 1 ;;'))
    done = _restore(host)
    assert done.returncode == 0, done.stderr
    calls = host.calls("docker")
    assert calls.index("stop app hocuspocus") < calls.index("alter database")


def test_a_file_whose_copying_back_was_cut_short_is_copied_by_the_next_restore(host: _Host):
    """Not left half there under its whole name, where the next one skips it."""
    host.program("docker", DOCKER.format(ask="exit 0", dump="exit 1"))
    digest = "ab" * 32
    (host.root / "blobs").mkdir()
    _ = (host.root / "blobs" / digest).write_text("a photo")
    host.program("cp", f'printf "a p" > "${{@: -1}}"; exit 1')  # the disk is full
    assert _restore(host).returncode != 0
    (host.root / "bin" / "cp").unlink()
    assert _restore(host).returncode == 0
    assert (host.root / "backend" / "blobs" / digest).read_text() == "a photo"


STARTED = '"inspect -f {{.State.StartedAt}}"*) echo 2026-01-01T00:00:00Z ;;'
WELL = f'{STARTED} "exec wsfs-aitutor-hocuspocus"*) echo 0 0 0 0 well 0 0 0 0 0 ;;'
"""What `docker` answers with for the documents' host, asked how it is, and for
since when anything runs."""


def _deploy(host: _Host, version_of_the_database: str, site: str = "echo '{\"status\":\"ok\"}'"):
    """prod.sh, of a version that brings the database to 0002. `site` is what
    asking for the site's own address does."""
    host.program("curl", site)
    host.program("sleep", "exit 0")
    (host.root / "backend" / "static").mkdir()
    _ = (host.root / "backend" / "static" / "index.html").write_text("")
    _ = (host.root / "backend" / ".env").write_text(
        "ENVIRONMENT=production\nSITE_ADDRESS=tutor.example.edu\nURL_BASE=https://tutor.example.edu\n"
        "JWT_SECRET_KEY=made-up\nDB_PASSWORD=made-up\nHOCUSPOCUS_SECRET=made-up\n"
    )
    host.program(
        "docker",
        f"""case "$*" in
            *to_regclass*|*"select version_num"*) {version_of_the_database} ;;
            *"alembic heads"*) echo "0002 (head)" ;;
            *pg_dump*) exit 1 ;;
            {WELL}
            "inspect "*|"ps "*) echo 0 ;;
        esac""",
    )
    return host.script("prod.sh")


def test_a_database_that_cannot_be_asked_its_version_is_not_migrated(host: _Host):
    """It was taken for a new one, which has nothing to back up first."""
    done = _deploy(host, "exit 2")
    assert done.returncode == 1 and "can't say which version it is at" in done.stderr
    assert "up -d --no-build app" not in host.calls("docker")


def test_a_database_is_not_migrated_without_a_backup(host: _Host):
    done = _deploy(host, "echo 0001")
    assert done.returncode == 1 and "Not going on without a backup" in done.stderr
    assert "up -d --no-build app" not in host.calls("docker")


def test_a_new_database_needs_no_backup(host: _Host):
    done = _deploy(host, "exit 0")
    assert done.returncode == 0, done.stderr
    assert "pg_dump" not in host.calls("docker")


def test_the_documents_host_is_replaced_while_the_backend_it_stores_with_still_serves(host: _Host):
    """What people have open is in its memory: it stores that as it stops."""
    done = _deploy(host, "exit 0")
    assert done.returncode == 0, done.stderr
    calls = host.calls("docker")
    assert calls.index("up -d --no-build --no-deps hocuspocus") < calls.index("up -d --no-build app")


@pytest.mark.parametrize("database, stopped", [("2026-01-02T00:00:00Z", True), ("2025-12-31T00:00:00Z", False)])
def test_a_documents_host_older_than_the_database_is_stopped_so_that_it_starts_afresh(
    host: _Host, database: str, stopped: bool
):
    """The database may have been put back to an earlier moment meanwhile, and
    `up` leaves the host's container, and all it remembers, as they are."""
    _ = _deploy(host, "exit 0")
    host.program(
        "docker",
        f"""case "$*" in
            "inspect -f {{{{.State.StartedAt}}}} wsfs-aitutor-db") echo {database} ;;
            "inspect -f {{{{.State.StartedAt}}}} wsfs-aitutor-hocuspocus") echo 2026-01-01T00:00:00Z ;;
            {WELL}
            "inspect "*|"ps "*) echo 0 ;;
        esac""",
    )
    (host.root / "docker.calls").unlink()
    done = host.script("prod.sh")
    assert done.returncode == 0, done.stderr
    before_it_starts = host.calls("docker").split("up -d --no-build --no-deps hocuspocus")[0]
    assert ("stop hocuspocus" in before_it_starts) is stopped


@pytest.mark.parametrize("restarting, looks", [(False, 6), (True, 4)])
def test_only_the_restarts_since_the_update_say_that_the_documents_host_will_not_answer(
    host: _Host, restarting: bool, looks: int
):
    """Docker's count holds those of last week too: a good update of the
    backend alone was given up, and the way back undoes its migrations. The
    last look of one that is given up is for the message."""
    _ = _deploy(host, "exit 0")
    asked, counted = host.root / "asked", host.root / "counted"
    host.program(
        "docker",
        f"""case "$*" in
            "exec wsfs-aitutor-hocuspocus"*) echo >> {asked}; [ "$(wc -l < {asked})" -ge 6 ] && echo 0 0 0 0 well ;;
            "inspect -f {{{{.RestartCount}}}} wsfs-aitutor-hocuspocus")
                {"echo >> " + str(counted) if restarting else ":"}
                echo $((7 + $(cat {counted} 2>/dev/null | wc -l))) ;;
            {STARTED}
            "inspect "*|"ps "*) echo 0 ;;
        esac""",
    )
    done = host.script("prod.sh")
    assert done.returncode == (1 if restarting else 0), done.stderr
    assert asked.read_text().count("\n") == looks


def test_production_does_not_start_without_the_secret_of_the_documents_host(host: _Host):
    _ = _deploy(host, "exit 0")
    settings = host.root / "backend" / ".env"
    _ = settings.write_text(settings.read_text().replace("HOCUSPOCUS_SECRET=made-up", "HOCUSPOCUS_SECRET="))
    before = host.calls("docker")
    done = host.script("prod.sh")
    assert done.returncode == 1 and "HOCUSPOCUS_SECRET" in done.stderr
    assert host.calls("docker") == before


def test_a_documents_host_that_does_not_answer_is_said_and_is_not_kept_as_a_good_version(host: _Host):
    _ = _deploy(host, "exit 0")
    host.program("docker", 'case "$*" in "exec wsfs-aitutor-hocuspocus"*) exit 1 ;; "inspect "*|"ps "*) echo 0 ;; esac')
    (host.root / "docker.calls").unlink()
    done = host.script("prod.sh")
    assert done.returncode == 1 and "the documents' host doesn't" in done.stderr
    assert "Production is at" not in done.stdout
    assert "tag " not in host.calls("docker")


@pytest.mark.parametrize("why, is_good", [("owed", True), ("backend-refuses", False), ("backend-silent", False)])
def test_an_update_is_good_once_the_backend_answers_the_documents_host(host: _Host, why: str, is_good: bool):
    """A file it can't store is told of by alert.sh, and is no reason to go back."""
    _ = _deploy(host, "exit 0")
    host.program(
        "docker",
        f"""case "$*" in "exec wsfs-aitutor-hocuspocus"*) echo 1 0 1 900 {why} 0 0 0 0 0 ;; {STARTED} "inspect "*|"ps "*) echo 0 ;; esac""",
    )
    done = host.script("prod.sh")
    assert (done.returncode == 0) is is_good, done.stderr
    assert is_good or f"the documents' host is not well: {why}" in done.stderr


@pytest.mark.parametrize("is_heard, looks", [(True, 4), (False, 91)])
def test_an_update_is_not_good_before_the_new_backend_answered_the_new_documents_host(
    host: _Host, is_heard: bool, looks: int
):
    """The host is replaced first, and the backend before this one answers it. It
    says that it is well for a minute and a half after that one stopped, though
    the new one may refuse it. The last look of an update that is given up is
    for the message."""
    _ = _deploy(host, "exit 0")
    asked = host.root / "asked"
    host.program(
        "docker",
        f"""case "$*" in
            "inspect -f {{{{.State.StartedAt}}}} wsfs-aitutor-backend") date -u -d "-40 seconds" +%FT%T.%NZ ;;
            "exec wsfs-aitutor-hocuspocus"*)
                echo >> {asked}
                [ {int(is_heard)} = 1 ] && [ "$(wc -l < {asked})" -ge 4 ] && silent=2 || silent=41
                echo 1 1 0 0 well 0 0 0 0 $silent ;;
            {STARTED}
            "image inspect"*latest*) echo new ;;
            "image inspect"*) echo old ;;
            "inspect "*|"ps "*) echo 0 ;;
        esac""",
    )
    (host.root / "docker.calls").unlink()
    done = host.script("prod.sh")
    assert done.returncode == (0 if is_heard else 1), done.stderr
    assert asked.read_text().count("\n") == looks
    assert ("tag wsfs-aitutor-app:latest wsfs-aitutor-app:serving" in host.calls("docker")) is is_heard
    assert is_heard or "has not heard from this backend yet" in done.stderr


def test_going_back_takes_the_documents_host_along(host: _Host):
    _ = _deploy(host, "exit 0")
    host.program(
        "docker",
        """case "$*" in
            "image inspect"*:previous) echo old ;;
            "image inspect"*|"inspect -f {{.Image}}"*) echo new ;;
            """
        + WELL
        + """
            "inspect "*|"ps "*) echo 0 ;;
        esac""",
    )
    done = host.script("prod.sh", "--previous")
    assert done.returncode == 0, done.stderr
    calls = host.calls("docker").splitlines()
    for image in ("wsfs-aitutor-app", "wsfs-aitutor-hocuspocus"):
        assert f"tag {image}:previous {image}:latest" in calls


def test_a_site_that_caddy_does_not_pass_on_is_not_said_to_be_up(host: _Host):
    """One whose Caddyfile was refused, say, and that keeps restarting. Only
    the backend was asked, from inside its own container."""
    done = _deploy(host, "exit 0", site="exit 7")
    assert done.returncode == 1
    assert "Production is at" not in done.stdout and "Caddy" in done.stderr
    assert "logs --tail 30 wsfs-aitutor-caddy-server" in host.calls("docker")


def test_the_version_running_before_the_first_update_is_kept_to_go_back_to(host: _Host):
    """Before it is built over: Docker drops an image that no tag names, and
    only prod.sh gives the one that runs another tag than the new one takes."""
    (host.root / "backend" / ".env").touch()
    host.program(
        "docker",
        """case "$*" in
            "image inspect"*serving) exit 1 ;;
            "inspect -f {{.Image}} wsfs-aitutor-backend") echo sha256:the-running-one ;;
        esac""",
    )
    assert host.script("prod-compose.sh", "build", "app").returncode == 0
    calls = host.calls("docker").splitlines()
    kept = calls.index("tag sha256:the-running-one wsfs-aitutor-app:serving")
    assert kept < next(at for at, call in enumerate(calls) if call.startswith("compose") and call.endswith("build app"))


def test_a_running_version_whose_image_is_gone_does_not_stop_the_next_from_being_built(host: _Host):
    """Docker drops an image no tag names, also one that is running: there is
    then nothing to go back to, and the way on must stay open."""
    (host.root / "backend" / ".env").touch()
    host.program(
        "docker",
        """case "$*" in
            "image inspect"*serving) exit 1 ;;
            "inspect -f {{.Image}} wsfs-aitutor-backend") echo sha256:gone ;;
            "tag "*) echo "No such image: sha256:gone" >&2; exit 1 ;;
        esac""",
    )
    done = host.script("prod-compose.sh", "build", "app")
    assert done.returncode == 0, done.stderr
    assert host.calls("docker").splitlines()[-1].endswith("build app")
    assert "nothing to go back to" in done.stderr


def test_a_version_that_does_not_answer_is_not_the_one_to_go_back_to(host: _Host):
    (host.root / "backend" / ".env").touch()
    host.program("docker", """case "$*" in "image inspect"*|exec*) exit 1 ;; inspect*) echo sha256:broken ;; esac""")
    assert host.script("prod-compose.sh", "build", "app").returncode == 0
    assert "tag " not in host.calls("docker")


def test_a_backup_that_hangs_does_not_hold_up_the_next_for_good(host: _Host):
    """Nor `prod.sh`, which makes one before it migrates. Somebody is told."""
    with open(host.backups / ".lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        done = host.script(
            "backup.sh", BACKUP_WAIT_SECONDS="1", ALERT_COMMAND=f"cat > {host.root}/told", **{"BLOB_S3_BUCKET": "x"}
        )
    assert done.returncode == 1
    assert "pg_dump" not in host.calls("docker")
    assert "another backup" in (host.root / "told").read_text()


def test_the_backup_a_deploy_makes_is_not_taken_for_backups_being_made(host: _Host):
    """The first update of a host that makes none ended without a word of it:
    the newest backup was a minute old, and the only one."""
    now = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    (host.backups / f"wsfs-aitutor-{now}-before-deploy.dump").touch()
    assert "NO BACKUPS ARE BEING MADE" in _deploy(host, "exit 0").stderr
    (host.backups / f"wsfs-aitutor-{now}.dump").touch()
    assert "NO BACKUPS ARE BEING MADE" not in host.script("prod.sh").stderr


def test_no_backup_reads_the_database_while_it_is_migrated(host: _Host):
    """A migration waits five seconds for whoever reads what it changes, and
    fails; a term's backup, every hour, reads for longer."""
    host.program("held", f"flock -n {host.backups / '.lock'} true && echo free || echo held")
    done = _deploy(
        host,
        f"""echo 0001 ;;
            *pg_dump*) echo a dump ;;
            *"pg_restore --list"*) echo TABLE DATA public alembic_version ;;
            *"up -d --no-build app"*) held > {host.root}/then""",
    )
    assert "Backing it up first" in done.stdout, done.stderr
    assert (host.root / "then").read_text() == "held\n"
