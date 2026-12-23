"""What tokens cost in dollars (`llms/prices.py`)."""

from datetime import date

import pytest

from llms.common import Usage
from llms.prices import dollars

DAY = date(2026, 12, 23)
MILLION = 1_000_000


def test_each_kind_of_token_is_counted_once_at_its_own_price():
    """A Sonnet answer: $2 of plain input, $10 of output (its thinking is
    part of that, not on top), $0.20 read, and of a million written, a
    quarter for an hour at $4 and the rest for five minutes at $2.50."""
    usage = Usage(MILLION, MILLION, MILLION, MILLION, thinking_tokens=400_000, cache_write_1h_tokens=250_000)
    assert dollars("claude-sonnet-5", usage, DAY) == pytest.approx(2 + 10 + 0.20 + 1 + 0.75 * 2.50)


def test_a_model_nobody_priced_costs_an_unknown_amount_and_not_nothing():
    assert dollars("a-model-of-tomorrow", Usage(100, 100), DAY) is None
    assert dollars("claude-sonnet-5", Usage(), DAY) is None, "nor does an answer nobody counted"
    assert dollars("claude-sonnet-5", Usage(0, 0), DAY) == 0


def test_an_answer_costs_what_its_model_did_that_day():
    usage = Usage(MILLION, 0)
    assert dollars("gemini-3.8-flash", usage, date(2026, 12, 31)) == pytest.approx(0.75)
    assert dollars("gemini-3.8-flash", usage, date(2027, 1, 1)) == pytest.approx(1.50)
