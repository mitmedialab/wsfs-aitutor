"""Whether the prices in `llms/prices.py` are still what two public lists say.

    ./backend/cli/check-prices.sh                    every model that has a price
    ./backend/cli/check-prices.sh claude-opus-5-6    and one that has none yet

THE PROVIDERS PUBLISH NO PRICES A PROGRAM CAN READ: Anthropic's, OpenAI's and
Google's lists of models say nothing of them. OpenRouter's does, for all four,
and so does LiteLLM's table. Neither needs a key.

IT CHANGES NOTHING. Either list can be wrong, or early: what it prints is for
somebody to check on the provider's own page, whose address is beside each
price, and write down there. The app never looks a price up itself, so a list
that is wrong or away for a day does not move anybody's spending limit.

THE PROVIDER'S OWN PRICE, not the first one shown. OpenRouter sells a model
from many hosts, at many speeds, and puts the cheapest first.

Exits 1 when a list disagrees, or says nothing of a model that was asked about
by name; 2 when neither list could be read.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from typing import Any, Mapping, NamedTuple, Sequence

from llms.prices import PRICES, price_of

OPENROUTER = "https://openrouter.ai/api/v1/models/{}/endpoints"
LITELLM = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"

FIELDS = ("input", "output", "cache_read", "cache_write", "cache_write_1h")
"""`Price`'s, in the order they are printed."""

Found = Mapping[str, float]
"""Dollars per million tokens, by field; without those a list does not give."""


class Maker(NamedTuple):
    """Who sells a model, by the names the lists have for them."""

    prefix: str
    """What its models' ids begin with."""
    author: str
    """Before the slash, at OpenRouter."""
    host: str
    """Its own host among OpenRouter's (`provider_name`)."""
    litellm: str
    """Before the id in LiteLLM's table."""


MAKERS = (
    Maker("claude", "anthropic", "Anthropic", ""),
    Maker("gpt", "openai", "OpenAI", ""),
    Maker("gemini", "google", "Google AI Studio", "gemini/"),
    Maker("moonshotai/", "moonshotai", "Moonshot AI", "moonshot/"),
)

OTHER_SPEEDS = {"flex", "fast", "ultrafast", "priority", "highspeed", "batch", "spot"}
"""The last part of a host's `tag` when it is another price for another speed."""


def maker_of(model: str) -> Maker | None:
    return next((maker for maker in MAKERS if model.startswith(maker.prefix)), None)


def openrouter_name(model: str, maker: Maker) -> str:
    """`claude-haiku-4-5-20251001` is `anthropic/claude-haiku-4.5` there."""
    name = model.removeprefix(f"{maker.author}/")
    name = re.sub(r"-\d{8}$", "", name)
    return f"{maker.author}/{re.sub(r'-(\d+)-(\d+)$', r'-\1.\2', name)}"


def _found(prices: Mapping[str, Any], names: Sequence[str]) -> Found:
    """`prices` are dollars for one token, some of them as text."""
    return {
        field: round(float(prices[name]) * 1_000_000, 6)
        for field, name in zip(FIELDS, names)
        if prices.get(name) is not None
    }


def in_openrouter(answer: Mapping[str, Any], maker: Maker) -> Found | None:
    """The maker's own standard price among a model's hosts, if it is one.

    WITHOUT WHAT GOOGLE CHARGES FOR A CACHE: what is given as the price of a
    write there is that of keeping it five minutes."""
    for endpoint in answer["data"]["endpoints"]:
        speed = str(endpoint.get("tag") or "").split("/")[-1]
        if endpoint["provider_name"] == maker.host and speed not in OTHER_SPEEDS:
            found = _found(
                endpoint["pricing"],
                ("prompt", "completion", "input_cache_read", "input_cache_write", "input_cache_write_1h"),
            )
            return {k: v for k, v in found.items() if maker.author != "google" or k != "cache_write"}
    return None


def in_litellm(table: Mapping[str, Any], model: str, maker: Maker) -> Found | None:
    """The maker's own price in LiteLLM's table, if it has the model."""
    entry = table.get(maker.litellm + model.removeprefix(f"{maker.author}/"))
    if entry is None or entry.get("input_cost_per_token") is None:
        return None
    return _found(
        entry,
        (
            "input_cost_per_token",
            "output_cost_per_token",
            "cache_read_input_token_cost",
            "cache_creation_input_token_cost",
            "cache_creation_input_token_cost_above_1hr",
        ),
    )


def differences(ours: Found, theirs: Found) -> list[str]:
    """Each price both give, where they differ."""
    return [
        f"{field} {ours[field]:g} here, {theirs[field]:g} there"
        for field in FIELDS
        if field in ours and field in theirs and abs(ours[field] - theirs[field]) > 1e-6
    ]


def line_for(model: str, found: Found) -> str:
    """The line for `PRICES`. A cache nobody prices costs what input does."""
    whole = {"cache_read": found["input"], "cache_write": found["input"], **found}
    return f'"{model}": (Price({", ".join(f"{field}={whole[field]:g}" for field in FIELDS if field in whole)}),),'


def _get(url: str) -> Any:
    request = urllib.request.Request(url, headers={"User-Agent": "check-prices"})
    with urllib.request.urlopen(request, timeout=20) as answer:
        return json.load(answer)


def _try(url: str) -> Any | None:
    """What is there, or None. Why not goes to the screen."""
    try:
        return _get(url)
    except (OSError, ValueError) as error:
        print(f"could not read {url}: {error}", file=sys.stderr)
        return None


def check(models: Sequence[str], day: date) -> int:
    makers = {model: maker for model in models if (maker := maker_of(model)) is not None}
    with ThreadPoolExecutor(8) as pool:
        table = pool.submit(_try, LITELLM)
        asked = {
            model: pool.submit(_try, OPENROUTER.format(openrouter_name(model, maker)))
            for model, maker in makers.items()
        }
    litellm = table.result()
    if litellm is None and all(one.result() is None for one in asked.values()):
        return 2

    exit_code = 0
    for model in models:
        maker = makers.get(model)
        lists: dict[str, Found | None] = {}
        if maker is not None:
            answer = asked[model].result()
            lists["OpenRouter"] = None if answer is None else in_openrouter(answer, maker)
            lists["LiteLLM"] = None if litellm is None else in_litellm(litellm, model, maker)
        found = {name: prices for name, prices in lists.items() if prices is not None}
        price = price_of(model, day)
        if price is None:
            print(f"{model}: no price here" + ("" if found else ", and neither list has one"))
            for name, prices in found.items():
                print(f"    {name}: {line_for(model, prices)}")
            exit_code = 1
            continue
        ours = {field: value for field in FIELDS if (value := getattr(price, field)) is not None}
        wrong = {name: said for name, prices in found.items() if (said := differences(ours, prices))}
        if not wrong:
            print(f"{model}: " + (f"as {' and '.join(found)} say" if found else "in neither list"))
            continue
        exit_code = 1
        print(f"{model}: differs")
        for name, said in wrong.items():
            print(f"    {name}: {'; '.join(said)}")
    return exit_code


def main() -> int:
    parser = argparse.ArgumentParser(description="Compare llms/prices.py with OpenRouter's and LiteLLM's prices.")
    _ = parser.add_argument("models", nargs="*", help="also these, by the provider's own id")
    models: list[str] = parser.parse_args().models
    return check(list(dict.fromkeys((*PRICES, *models))), date.today())


if __name__ == "__main__":
    sys.exit(main())
