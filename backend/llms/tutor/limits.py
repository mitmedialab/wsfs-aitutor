"""What the tutor may spend: the limits of this deployment.

A question costs a cent or so, and nothing about the app makes a script ask
only one. The provider's own spend limit is the last line, and stops the tutor
for everybody at once; these stop one answer, and one person, long before that.

A QUESTION OVER A LIMIT IS REFUSED BEFORE ANYTHING IS WRITTEN (`routes.ask`,
429), with a sentence for the person: it is not in their transcript, and the
panel gives them back what they typed. A question no model would be asked --
the tutor is off, or has no key -- is never refused, though it is one of the
hour's questions once the tutor is back on.

EACH IS AN ENVIRONMENT VARIABLE (`from_environment`), read once, as the
deployment's tutor is built (`deployed.py`). Unset is the default here, and
`0` is no limit.
"""

from __future__ import annotations

import logging
import math
import os
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Mapping
from uuid import UUID

from sqlmodel import col, desc, func, select
from sqlmodel.ext.asyncio.session import AsyncSession

from llms.common import Usage
from llms.prices import dollars

from .models import ChatAnswer, ChatQuestion, ChatUsage

HOUR = timedelta(hours=1)
DAY = timedelta(days=1)

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Limits:
    """Each limit, or None for none."""

    tokens_per_answer: int | None = 300_000
    """`TUTOR_MOST_TOKENS_PER_ANSWER`: how many tokens one answer may use before
    it must finish in words, every round's prompt and output counted, from the
    cache or not. The rounds are bounded too (`rounds.MOST_TOOL_ROUNDS`), but
    not what a round reads: twelve rounds of eight long files each are over four
    million tokens, and $3.70 on Sonnet. An answer that uses all twelve rounds
    as they are meant to be used, late in a long conversation, comes to about
    240,000. It can go over by what its last calls gave it to read."""

    answers_at_once: int | None = 2
    """`TUTOR_MOST_ANSWERS_AT_ONCE`: how many of one person's questions may be
    being answered at a time, in every workspace of theirs. The panel asks one
    at a time, so two is a second tab."""

    questions_per_hour: int | None = 60
    """`TUTOR_MOST_QUESTIONS_PER_HOUR`: how many one person may ask in any
    sixty minutes. One a minute for an hour is more than anybody reads."""

    dollars_per_person: float | None = 5.0
    """`TUTOR_MOST_DOLLARS_PER_PERSON_PER_DAY`: what one person's answers may
    cost in any 24 hours, by the tokens they used and `llms/prices.py`: some
    three hundred ordinary questions. What is being answered now is not in it
    yet, so it can be passed by that much."""

    dollars_in_all: float | None = None
    """`TUTOR_MOST_DOLLARS_PER_DAY`: the same for everybody together. None
    unless a deployment says, because only it knows how many people it has."""


VARIABLES: Mapping[str, str] = {
    "tokens_per_answer": "TUTOR_MOST_TOKENS_PER_ANSWER",
    "answers_at_once": "TUTOR_MOST_ANSWERS_AT_ONCE",
    "questions_per_hour": "TUTOR_MOST_QUESTIONS_PER_HOUR",
    "dollars_per_person": "TUTOR_MOST_DOLLARS_PER_PERSON_PER_DAY",
    "dollars_in_all": "TUTOR_MOST_DOLLARS_PER_DAY",
}


def from_environment(environment: Mapping[str, str] = os.environ) -> Limits:
    """The limits this deployment sets. A value that is not a number is said
    in the log, and the default holds: a typo must not lift a limit."""
    chosen: dict[str, Any] = {}
    for field, variable in VARIABLES.items():
        value = environment.get(variable, "").strip()
        if not value:
            continue
        try:
            number = float(value) if field.startswith("dollars") else int(value)
            if not 0 <= number < math.inf:
                raise ValueError(value)
        except ValueError:
            logger.warning("%s=%s is not a number of 0 or more, so its default holds", variable, value)
            continue
        chosen[field] = number or None
    return Limits(**chosen)


def say_too_many_at_once(limits: Limits) -> str:
    """What a person with as many answers in progress as they may have is told."""
    most = limits.answers_at_once
    return (
        f"The tutor is still answering {'your last question' if most == 1 else f'{most} of your questions'}."
        " Ask again when it has finished."
    )


async def find_passed(session: AsyncSession, limits: Limits, person: UUID, at: datetime) -> str | None:
    """What to tell `person`, who has passed a limit on what may be asked or
    spent by `at`; None when they have passed none."""
    if limits.questions_per_hour is not None:
        # The newest but N - 1: while it is under an hour old, there are N.
        asked = (
            await session.exec(
                select(ChatQuestion.timestamp)
                .where(col(ChatQuestion.user_id) == person, col(ChatQuestion.timestamp) > at - HOUR)
                .order_by(desc(col(ChatQuestion.timestamp)))
                .offset(limits.questions_per_hour - 1)
                .limit(1)
            )
        ).first()
        if asked is not None:
            minutes = math.ceil((asked + HOUR - at) / timedelta(minutes=1))
            return (
                f"You have asked the tutor {limits.questions_per_hour} questions in the last hour, which is as many as"
                f" it takes from one person. You can ask again in {minutes} minute{'' if minutes == 1 else 's'}."
            )
    if limits.dollars_per_person is not None and await _spent(session, at, person) >= limits.dollars_per_person:
        return (
            "The tutor has done as much for you in the last day as it may for one person."
            " You can ask again tomorrow, or talk to your course staff now."
        )
    if limits.dollars_in_all is not None and await _spent(session, at) >= limits.dollars_in_all:
        return (
            "The tutor has reached what it may spend in a day, for everybody."
            " You can ask again tomorrow, or talk to your course staff now."
        )
    return None


async def _spent(session: AsyncSession, at: datetime, person: UUID | None = None) -> float:
    """What the answers of the day before `at` cost, `person`'s or everybody's.
    An answer whose model has no price counts as nothing here: every model the
    tutor offers has one."""
    counts = [
        func.sum(col(getattr(ChatUsage, name)))
        for name in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cache_write_1h_tokens")
    ]
    query = (
        select(ChatAnswer.model, *counts)  # pyright: ignore[reportCallIssue, reportArgumentType]
        .join(ChatUsage, col(ChatUsage.answer_id) == col(ChatAnswer.id))
        # One moment, asked of both: each table then finds its rows by its own
        # index, whether they are one person's or everybody's.
        .where(col(ChatAnswer.timestamp) > at - DAY, col(ChatUsage.timestamp) > at - DAY)
        .group_by(col(ChatAnswer.model))
    )
    if person is not None:
        query = query.where(col(ChatAnswer.user_id) == person)
    spent = 0.0
    for model, read, said, from_cache, to_cache, for_an_hour in (await session.exec(query)).all():
        usage = Usage(read, said, from_cache, to_cache, cache_write_1h_tokens=for_an_hour)
        spent += dollars(model, usage, at.date()) or 0
    return spent
