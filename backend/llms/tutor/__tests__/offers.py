"""The models a question may name, and the levels each may be asked to think at."""

from datetime import date

from llms.prices import price_of
from llms.tutor.llm import FALLBACK, OFFERS


def test_kimi_offers_no_level_at_which_it_stops_using_its_tools():
    """Measured on the request the app sends for "Can you fix it?": with
    reasoning off, no tool call in three tries (once: "I can't directly modify
    files"); at `low`, a read or an offered edit in all three. The panel
    starts at the least level offered, so an `off` here would be the level
    every unchosen question went at."""
    kimi = OFFERS["moonshotai/kimi-k3"]
    assert kimi.levels_least_first == ("low", "medium", "high")
    assert kimi.default == "low"
    assert kimi.find_nearest_level("off") == "low"


def test_every_default_is_a_level_the_model_has_or_says_nothing():
    for model, offer in OFFERS.items():
        assert offer.default == "default" or offer.default in offer.levels, model


def test_every_model_that_may_answer_has_a_price():
    """`tutor-reading.sh` counts in dollars, and leaves out an answer whose
    model has no price."""
    assert [model for model in (*OFFERS, FALLBACK) if price_of(model, date(2026, 12, 23)) is None] == []
