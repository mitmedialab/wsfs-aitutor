"""Reading two public price lists (`scripts/check_prices.py`). The answers here
are shaped like the ones they gave on 2026-12-25; nothing is fetched."""

from datetime import date
from typing import Any

import pytest

from llms.prices import PRICES, price_of
from scripts import check_prices
from scripts.check_prices import differences, in_litellm, in_openrouter, line_for, maker_of, openrouter_name


def _maker(model: str) -> check_prices.Maker:
    maker = maker_of(model)
    assert maker is not None
    return maker


def _host(name: str, tag: str, prompt: str, completion: str, read: str = "0") -> dict[str, Any]:
    pricing = {"prompt": prompt, "completion": completion, "input_cache_read": read}
    return {"provider_name": name, "tag": tag, "pricing": pricing}


KIMI = {
    "data": {
        "endpoints": [
            _host("Wafer", "wafer", "0.000000192", "0.0000159", "0.000000182"),
            _host("Moonshot AI", "moonshotai/highspeed", "0.000006", "0.00003", "0.0000003"),
            _host("Moonshot AI", "moonshotai/mxfp4", "0.000003", "0.000015", "0.0000003"),
        ]
    }
}


def test_every_model_with_a_price_has_a_maker_to_ask_about():
    assert [model for model in PRICES if maker_of(model) is None] == []


@pytest.mark.parametrize(
    ("model", "name"),
    [
        ("claude-sonnet-5", "anthropic/claude-sonnet-5"),
        ("claude-sonnet-5-6", "anthropic/claude-sonnet-5.6"),
        ("claude-haiku-4-5-20251001", "anthropic/claude-haiku-4.5"),
        ("gpt-6.2-sol", "openai/gpt-6.2-sol"),
        ("gemini-4-neon", "google/gemini-4-neon"),
        ("moonshotai/kimi-k3.1-pro", "moonshotai/kimi-k3.1-pro"),
    ],
)
def test_a_model_is_asked_for_by_the_name_openrouter_has_for_it(model: str, name: str):
    assert openrouter_name(model, _maker(model)) == name


def test_the_price_read_is_the_makers_own_and_not_the_cheapest_hosts_or_a_faster_one():
    kimi = _maker("moonshotai/kimi-k3")
    assert in_openrouter(KIMI, kimi) == {"input": 3, "output": 15, "cache_read": 0.3}
    assert in_openrouter({"data": {"endpoints": KIMI["data"]["endpoints"][:2]}}, kimi) is None


def test_what_google_charges_to_keep_a_cache_is_not_read_as_the_price_of_a_write():
    host = _host("Google AI Studio", "google-ai-studio", "0.00000075", "0.00000375", "0.000000075")
    host["pricing"]["input_cache_write"] = "0.0000000416666666666667"
    found = in_openrouter({"data": {"endpoints": [host]}}, _maker("gemini-3.8-flash"))
    assert found == {"input": 0.75, "output": 3.75, "cache_read": 0.075}


def test_litellms_table_is_read_by_the_makers_own_name():
    table = {
        "gemini/gemini-3.8-flash": {"input_cost_per_token": 7.5e-07, "output_cost_per_token": 3.75e-06},
        "gemini-3.8-flash": {"input_cost_per_token": 9, "output_cost_per_token": 9},
        "claude-of-tomorrow": {"litellm_provider": "anthropic"},
    }
    assert in_litellm(table, "gemini-3.8-flash", _maker("gemini-3.8-flash")) == {"input": 0.75, "output": 3.75}
    assert in_litellm(table, "claude-of-tomorrow", _maker("claude-of-tomorrow")) is None, "named, but not priced"
    assert in_litellm(table, "gpt-6.2-sol", _maker("gpt-6.2-sol")) is None


def test_only_what_both_give_is_compared():
    ours = {"input": 3, "output": 15, "cache_read": 0.3, "cache_write": 3}
    assert differences(ours, {"input": 3, "output": 15.0000000001}) == []
    assert differences(ours, {"input": 2, "output": 15}) == ["input 3 here, 2 there"]


def test_the_line_it_writes_is_one_the_table_takes():
    line = line_for("m", {"input": 1.5, "output": 7.5, "cache_read": 0.075})
    assert line == '"m": (Price(input=1.5, output=7.5, cache_read=0.075, cache_write=1.5),),'


def _answering(monkeypatch: pytest.MonkeyPatch, openrouter: Any, litellm: Any) -> None:
    monkeypatch.setattr(check_prices, "_try", lambda url: litellm if url == check_prices.LITELLM else openrouter)


def test_it_says_which_list_differs_and_exits_1(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]):
    day = date(2026, 12, 25)
    price = price_of("moonshotai/kimi-k3", day)
    assert price is not None and (price.input, price.output) == (3, 15)

    _answering(monkeypatch, KIMI, {})
    assert check_prices.check(["moonshotai/kimi-k3"], day) == 0
    assert "as OpenRouter say" in capsys.readouterr().out

    changed = {"moonshot/kimi-k3": {"input_cost_per_token": 4e-06, "output_cost_per_token": 1.5e-05}}
    _answering(monkeypatch, KIMI, changed)
    assert check_prices.check(["moonshotai/kimi-k3"], day) == 1
    assert "LiteLLM: input 3 here, 4 there" in capsys.readouterr().out


def test_a_model_without_a_price_gets_its_line_and_exits_1(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    _answering(monkeypatch, None, {"gpt-of-tomorrow": {"input_cost_per_token": 1e-06, "output_cost_per_token": 5e-06}})
    assert check_prices.check(["gpt-of-tomorrow"], date(2026, 12, 25)) == 1
    assert '"gpt-of-tomorrow": (Price(input=1, output=5' in capsys.readouterr().out


def test_neither_list_answering_is_not_agreement(monkeypatch: pytest.MonkeyPatch):
    _answering(monkeypatch, None, None)
    assert check_prices.check(["claude-sonnet-5"], date(2026, 12, 25)) == 2
