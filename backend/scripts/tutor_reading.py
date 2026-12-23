"""How the tutor reads, from what each answer keeps: a read-only report.

    ./backend/cli/tutor-reading.sh                 the last 7 days
    ./backend/cli/tutor-reading.sh --days 30
    ./backend/cli/tutor-reading.sh --since 2026-12-01 --until 2026-12-08
    ./backend/cli/tutor-reading.sh --each          a line per answer as well
    ./backend/cli/tutor-reading.sh --json          the counts as JSON

which runs `python -m scripts.tutor_reading` in the backend's container. What
was on screen, what went with each question (the prefill), every read the
tutor made itself and the round it made it in, and what each answer cost, in
tokens, dollars and time: see `llms/tutor/evals/reading.py`, which says what the tables can and cannot
show.

READ ONLY TWICE OVER. The connection is opened with every transaction read
only (`default_transaction_read_only`), and the report runs in one READ ONLY
transaction besides, which it rolls back: Postgres refuses any write. It
prints counts and categories, never a question, an answer, a file, a user
or a path, so it is safe to run against production.
"""

from __future__ import annotations

import argparse
import asyncio
from datetime import datetime, timedelta, timezone

from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from database.config import ConfigFromEnvironment, config_to_url
from llms.tutor.evals import reading


def read_only_engine():
    """An engine whose every connection is read only from the start, named
    so it can be told apart in `pg_stat_activity`."""
    return create_async_engine(
        config_to_url(ConfigFromEnvironment()),
        poolclass=NullPool,
        connect_args={"server_settings": {"default_transaction_read_only": "on", "application_name": "tutor-reading"}},
    )


def _when(value: str) -> datetime:
    moment = datetime.fromisoformat(value)
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


async def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="tutor-reading", description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("--days", type=float, default=7, help="questions asked in the last N days (default 7)")
    parser.add_argument("--since", type=_when, help="questions asked from this time (ISO 8601, UTC unless it says)")
    parser.add_argument("--until", type=_when, help="... and before this one")
    parser.add_argument("--all", action="store_true", help="every question ever asked")
    parser.add_argument("--each", action="store_true", help="a line per answer too: categories, no ids, text or paths")
    parser.add_argument("--json", action="store_true", help="the counts as JSON")
    args = parser.parse_args(argv)
    since = None if args.all else (args.since or datetime.now(timezone.utc) - timedelta(days=args.days))
    engine = read_only_engine()
    try:
        found = await reading.report(engine, since=since, until=args.until)
    finally:
        await engine.dispose()
    print(found.as_json() if args.json else found.as_text(each=args.each))
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
