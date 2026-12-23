"""The Y-Sweet in development (`docker/dev.compose.yml`) and the one on a
server of its own (`docker/y-sweet-server/compose.yml`) are the same server,
and neither refuses or loses what the app sends it (COLLABORATION.md)."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
import yaml

BACKEND = Path(__file__).parents[2]
DEVELOPMENT = BACKEND / "docker/dev.compose.yml"
OF_ITS_OWN = BACKEND / "docker/y-sweet-server/compose.yml"


def y_sweet(compose: Path) -> dict[str, Any]:
    return yaml.safe_load(compose.read_text())["services"]["y-sweet"]


def option(compose: Path, name: str) -> str | None:
    said = [part.removeprefix(f"--{name}=") for part in y_sweet(compose)["command"] if part.startswith(f"--{name}=")]
    return said[0] if said else None


def test_both_run_the_same_y_sweet():
    images = {y_sweet(compose)["image"] for compose in (DEVELOPMENT, OF_ITS_OWN)}
    assert len(images) == 1 and "@sha256:" in images.pop()


@pytest.mark.parametrize("compose", [DEVELOPMENT, OF_ITS_OWN], ids=["development", "of its own"])
def test_a_stop_loses_nothing_and_a_kill_a_second(compose: Path):
    assert (y_sweet(compose)["stop_signal"], option(compose, "checkpoint-freq-seconds")) == ("SIGINT", "1")


@pytest.mark.parametrize("compose", [DEVELOPMENT, OF_ITS_OWN], ids=["development", "of its own"])
def test_a_room_takes_any_file_the_app_does(compose: Path):
    """Y-Sweet refuses an update over 2 MB unless told otherwise, and then a
    file larger than that never gets into its room."""
    work = re.search(r"request_body @work \{\s*max_size (\d+)MB", (BACKEND / "Caddyfile").read_text())
    assert work is not None
    assert int(option(compose, "max-body-size") or 2_000_000) > int(work[1]) * 1_000_000
