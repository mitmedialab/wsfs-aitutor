"""What a model's tokens cost, in dollars: the one place a price is written down.

FOR WATCHING, NOT FOR A BILL. The provider's invoice is what is owed. This is
what `./backend/cli/tutor-reading.sh` prints and what a day's spending is
limited by (`llms/tutor/limits.py`), worked out from the tokens each answer
kept (`ChatUsage`), so a price put right here puts right every answer already
given.

A MODEL THAT IS NOT HERE HAS NO PRICE, and `dollars` says None rather than
guess: a total that leaves answers out has to say so. A model the app offers
must be here (`llms/tutor/__tests__/offers.py`).

WHERE EACH COMES FROM is beside it, with the day it was read. When a vendor
changes one, add a `Price` with the day it starts (`since`) after the others:
what was said before that day is still counted at what it cost.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from typing import Mapping, Protocol


@dataclass(frozen=True)
class Price:
    """Dollars per million tokens, at the standard tier."""

    input: float
    """Read at full price: neither from a cache nor into one."""
    output: float
    """Produced, thinking included: all of these bill it as output."""
    cache_read: float
    cache_write: float
    """Written to the cache, in place of `input` and not on top of it. The
    input price where a vendor charges nothing for the writing."""
    cache_write_1h: float | None = None
    """Written to last an hour, where that has a price of its own."""
    since: date = date.min


PRICES: Mapping[str, tuple[Price, ...]] = {
    # https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-23.
    "claude-sonnet-5": (Price(input=2, output=10, cache_read=0.20, cache_write=2.50, cache_write_1h=4),),
    "claude-haiku-4-5-20251001": (Price(input=1, output=5, cache_read=0.10, cache_write=1.25, cache_write_1h=2),),
    # https://developers.openai.com/api/docs/models/gpt-5.6-terra, as a search
    # and LiteLLM's price table quoted it on 2026-12-23: the page itself could
    # not be opened. The write is 1.25x the input, by OpenAI's caching guide.
    # A prompt over 272,000 tokens costs twice this; none here comes near it.
    "gpt-5.6-terra": (Price(input=2, output=12, cache_read=0.20, cache_write=2.50),),
    # https://ai.google.dev/gemini-api/docs/pricing, quoted the same way that
    # day: an introductory price through 2026-12-31, then twice it. CHECK THE
    # SECOND ROW against the page once it is in force.
    "gemini-3.8-flash": (
        Price(input=0.75, output=3.75, cache_read=0.075, cache_write=0.75),
        Price(input=1.50, output=7.50, cache_read=0.15, cache_write=1.50, since=date(2027, 1, 1)),
    ),
    # https://openrouter.ai/moonshotai/kimi-k3, quoted the same way that day.
    # OpenRouter picks the host, and one may charge less.
    "moonshotai/kimi-k3": (Price(input=3, output=15, cache_read=0.30, cache_write=3),),
}


class Counts(Protocol):
    """A count of tokens, whoever's: `llms.common.Usage`, the tutor's own
    `Usage`, a `ChatUsage` row."""

    @property
    def input_tokens(self) -> int | None: ...
    @property
    def output_tokens(self) -> int | None: ...
    @property
    def cache_read_tokens(self) -> int | None: ...
    @property
    def cache_write_tokens(self) -> int | None: ...
    @property
    def cache_write_1h_tokens(self) -> int | None: ...


def price_of(model: str, day: date) -> Price | None:
    """What `model` cost on `day`, or None when nobody has written it down."""
    in_force = [price for price in PRICES.get(model, ()) if price.since <= day]
    return in_force[-1] if in_force else None


def dollars(model: str, usage: Counts, day: date) -> float | None:
    """What `usage` of `model` cost on `day`. None without a price, or when
    the provider counted nothing."""
    price = price_of(model, day)
    if price is None or (usage.input_tokens is None and usage.output_tokens is None):
        return None
    hour = usage.cache_write_1h_tokens or 0
    hour_price = price.cache_write if price.cache_write_1h is None else price.cache_write_1h
    return (
        (usage.input_tokens or 0) * price.input
        + (usage.output_tokens or 0) * price.output
        + (usage.cache_read_tokens or 0) * price.cache_read
        + max(0, (usage.cache_write_tokens or 0) - hour) * price.cache_write
        + hour * hour_price
    ) / 1_000_000
