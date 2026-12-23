"""How the tutor reads (`evals/reading.py`): the report, from what answers keep.

The first tests drive real questions through the real route with scripted
tutors (`run_scenario`), once as it was before the prefill and once with the
rule, and read the report back: the counts are what the scripts make. The
rest classify answers built by hand, for what no scenario has on screen yet
(boards, documents, pictures, tabs behind, rows kept before the screen was).

`EVAL_READING_EVIDENCE=1` also runs every scenario both ways and prints both
reports, for a before-and-after comparison.
"""

from __future__ import annotations

import dataclasses
import os
from typing import Any

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from conftest import TestClient, TestSession
from database.root import Database
from llms.deciders import Judgment
from llms.tutor import prefill
from llms.tutor.evals import reading
from llms.tutor.evals.models import ScriptedTutor, ScriptPolicy
from llms.tutor.evals.runner import run_scenario
from llms.tutor.evals.scenario import load_all

SCENARIOS = {one.name: one for one in load_all()}


def _group(found: reading.Report, budget: str) -> reading.Summary:
    return next(one for one in found.summaries if one.group == ("scripted", "rule", budget))


async def test_the_report_counts_each_read_by_what_it_was_of_and_whether_the_rule_would_have_sent_it(
    test_session: TestSession, test_client: TestClient, test_db: Database
):
    """Off-by-one: two questions about main.py, focused, alone on screen,
    with a run in its terminal. Each turn's script reads main.py; the first
    points at lines in it too (`show_lines`, not a read).

    BEFORE (no text up front), both reads are the tutor's own, in the first
    round, of the focused file, and the rule would have sent it: two rounds
    each. WITH THE RULE, main.py goes up front both times, the scripted
    tutor does not read it again, and the second answer takes one round."""
    scenario = SCENARIOS["off-by-one-average"]
    for name in ("before", "rule"):
        result = await run_scenario(
            scenario, lambda: ScriptedTutor(ScriptPolicy()), test_session, test_client, prefilling=(name, prefill.settings_named(name))
        )
        assert result.passed, result.failed()
    found = await reading.report(test_db.engine)

    before = _group(found, "0")
    assert before.answers == 2 and before.failed == 0
    assert before.focused == {"code": 2} and before.on_screen == {"1": 2} and before.behind == {"0": 2}
    assert before.rounds == {"2": 2} and before.rounds_exact == 2
    assert before.reads == 2 and before.by_tool == {"read_file": 2}
    assert before.by_target == {reading.FOCUSED: 2}
    assert before.by_coverage == {reading.RULE: 2}
    assert before.by_round == {"1": 2}
    assert before.other_tools == {"show_lines": 1}
    assert before.with_prefill == 2 and before.outcomes == {"rule": 2}
    assert sum(before.sent.values()) == 0
    assert before.numbers["answers_with_usage"] == 2

    rule = _group(found, "12,000")
    assert rule.answers == 2
    assert rule.rounds == {"2": 1, "1": 1} and rule.rounds_mean == 1.5
    assert rule.reads == 0 and rule.other_tools == {"show_lines": 1}
    assert rule.sent == {reading.FOCUSED: 2} and rule.sent_reread == 0

    every = next(one for one in found.summaries if one.group[0] == "all")
    assert every.answers == 4 and every.reads == 2


async def test_the_report_says_what_the_answers_cost_and_how_many_it_could_not_price(
    test_session: TestSession, test_client: TestClient, test_db: Database
):
    """The scripted tutor's answers have no price, so their cost is said to be
    left out. Given a model that has one, and what a provider would have
    counted, each is that model's prices times its tokens."""
    result = await run_scenario(SCENARIOS["off-by-one-average"], lambda: ScriptedTutor(ScriptPolicy()), test_session, test_client)
    assert result.passed, result.failed()
    page = (await reading.report(test_db.engine)).as_text()
    assert "$0.0000 in all, - an answer (mean), - the most; 2 left out" in page

    await test_session.exec(text("UPDATE wsfs_chat_answers SET model = 'claude-sonnet-5', timestamp = '2026-12-23T12:00Z'"))  # pyright: ignore[reportCallIssue, reportArgumentType]
    await test_session.exec(  # pyright: ignore[reportCallIssue]
        text(  # pyright: ignore[reportArgumentType]
            "UPDATE wsfs_chat_usage SET input_tokens = 1000, output_tokens = 500, thinking_tokens = 200,"
            " cache_read_tokens = 10000, cache_write_tokens = 4000, cache_write_1h_tokens = 3000"
        )
    )
    await test_session.commit()
    found = await reading.report(test_db.engine)
    [summary] = found.summaries
    each = (1000 * 2 + 500 * 10 + 10_000 * 0.20 + 1000 * 2.50 + 3000 * 4) / 1_000_000
    assert summary.numbers["dollars_mean"] == pytest.approx(each)
    assert summary.numbers["dollars_total"] == pytest.approx(2 * each)
    assert "$0.0470 in all, $0.0235 an answer (mean), $0.0235 the most\n" in found.as_text()
    assert "thinking 200" in found.as_text()


async def test_a_read_a_decider_said_no_to_is_a_miss_and_one_it_sent_and_the_tutor_read_again_a_re_read(
    test_session: TestSession, test_client: TestClient, test_db: Database
):
    """Infinite loop: the script reads what main.py's run printed, then main.py.
    The rule sends main.py; the run's output is a decider's to send. One that
    says no (0.1) to everything leaves the tutor to read it: a miss. One that
    says yes sends it, and the scripted tutor, which skips only a file the
    question carries, reads it again: a re-read."""

    class Saying:
        def __init__(self, name: str, probability: float) -> None:
            self.name, self.probability = name, probability

        async def judge(self, state: Any, questions: Any) -> Judgment:
            return Judgment(probabilities={key: self.probability for key in questions}, model=f"{self.name}-1")

    scenario = SCENARIOS["infinite-loop-countdown"]
    for decider in (Saying("no", 0.1), Saying("yes", 1.0)):
        await run_scenario(
            scenario,
            lambda: ScriptedTutor(ScriptPolicy()),
            test_session,
            test_client,
            prefilling=(decider.name, prefill.Settings(decider=decider)),
        )
    found = await reading.report(test_db.engine)
    by_decider = {one.group[1]: one for one in found.summaries}

    no = by_decider["no"]
    assert no.outcomes == {"decided": no.answers}
    assert no.by_target == {reading.RUN: no.answers}
    assert no.by_coverage == {reading.MISSED: no.answers}
    assert no.misses == {"0.1-0.2": no.answers}
    assert no.sent == {reading.FOCUSED: no.answers}

    yes = by_decider["yes"]
    assert yes.by_coverage == {reading.SENT: yes.answers}
    assert yes.sent[reading.RUN] == yes.answers and yes.sent_reread == yes.answers


async def test_the_report_says_nothing_of_what_was_asked_answered_or_read(
    test_session: TestSession, test_client: TestClient, test_db: Database
):
    scenario = SCENARIOS["long-session"]
    result = await run_scenario(scenario, lambda: ScriptedTutor(ScriptPolicy()), test_session, test_client)
    found = await reading.report(test_db.engine)
    page, counts = found.as_text(each=True), found.as_json()
    assert len(found.readings) == len(scenario.turns)
    for turn, trace in zip(scenario.turns, result.turns):
        assert turn.say not in page and turn.say not in counts
        assert trace.answer[:40] not in page and trace.answer[:40] not in counts
    for path in (*scenario.files, "/tutor/progress.md", "poem.txt"):
        assert path not in page and path not in counts
    summary = found.summaries[0]
    assert summary.by_tool["search_files"] >= 1 and summary.by_tool["file_history"] >= 1
    assert summary.target_by_coverage[(reading.WORKSPACE, reading.NEITHER)] >= 1


async def test_the_report_reads_in_a_transaction_that_refuses_to_write(test_db: Database):
    async with reading.read_only(test_db.engine) as connection:
        assert (await connection.execute(text("SHOW transaction_read_only"))).scalar() == "on"
        with pytest.raises(DBAPIError, match="read-only transaction"):
            await connection.execute(text("CREATE TABLE written_by_a_report (id int)"))


# -- answers built by hand ------------------------------------------------------------------


def _screen(**more: Any) -> dict[str, Any]:
    return {
        "focused": "main.py",
        "on_screen": [
            {"path": "main.py", "kind": "code", "size": 900, "text": True, "picture": False, "runs": 1},
            {"path": "sketch.board", "kind": "board", "size": 20_000, "text": True, "picture": False, "runs": 0},
            {"path": "deck.cards", "kind": "flashcards", "size": 400, "text": True, "picture": False, "runs": 0},
        ],
        "behind": ["notes.md"],
        "shown_above": ["INSTRUCTIONS.md"],
        "text_budget": prefill.MOST_TEXT_UP_FRONT,
        "candidates": [
            "read_file sketch.board",
            "picture sketch.board",
            "picture deck.cards",
            "read_run_output main.py",
            "read_file INSTRUCTIONS.md",
            "read_file notes.md",
            "read_file data.csv",
        ],
        **more,
    }


def _tool(name: str, round_: int | None = None, ok: bool = True, **tool_input: Any) -> dict[str, Any]:
    part = {"type": "tool", "name": name, "input": tool_input, "ok": ok}
    if round_ is not None:
        part["round"] = round_
    return part


def _kept(parts: list[dict[str, Any]], screen: dict[str, Any] | None = None, **row: Any) -> reading.Kept:
    return reading.Kept(
        model="m",
        failure=None,
        parts=parts,
        on_screen_entries=3,
        total_ms=1_000,
        prefill={
            "decider": None,
            "outcome": "rule",
            "milliseconds": 4,
            "decision_milliseconds": None,
            "rule": ["read_file deck.cards", "read_file main.py"],
            "chosen": [],
            "probabilities": {},
            "screen": screen if screen is not None else _screen(),
            **row,
        },
    )


def _seen(one: reading.Reading) -> list[tuple[str, str, str]]:
    return [(read.tool, read.target, read.coverage) for read in one.reads]


def test_each_read_is_told_apart_by_where_it_was_on_their_screen():
    one = reading.classify(
        _kept(
            [
                _tool("read_file", 0, path="./main.py"),
                _tool("read_file", 0, path="sketch.board"),
                _tool("read_file", 1, path="sketch.board", picture=True),
                _tool("read_file", 1, path="deck.cards"),
                _tool("read_file", 1, path="deck.cards", picture=True),
                _tool("read_run_output", 2),
                _tool("read_file", 2, path="notes.md"),
                _tool("read_file", 2, path="INSTRUCTIONS.md"),
                _tool("read_file", 2, path="data.csv"),
                _tool("read_file", 2, path="src/big.py"),
                _tool("read_file", 2, path="/course/README.md"),
                _tool("read_file", 2, path="main.py", version=3),
                _tool("list_files", 2, path="/activity"),
                _tool("propose_edit", 3, path="main.py"),
            ]
        )
    )
    assert _seen(one) == [
        ("read_file", reading.FOCUSED, reading.SENT),
        ("read_file", reading.ON_SCREEN, reading.CANDIDATE),
        ("read_file", reading.PICTURE, reading.CANDIDATE),
        ("read_file", reading.ON_SCREEN, reading.SENT),
        ("read_file", reading.PICTURE, reading.CANDIDATE),
        ("read_run_output", reading.RUN, reading.CANDIDATE),
        ("read_file", reading.BEHIND, reading.CANDIDATE),
        ("read_file", reading.SHOWN_ABOVE, reading.CANDIDATE),
        ("read_file", reading.NOT_OPEN, reading.CANDIDATE),
        ("read_file", reading.NOT_OPEN, reading.NEITHER),
        ("read_file", reading.FOLDERS, reading.NEITHER),
        ("read_file", reading.FOCUSED, reading.NEITHER),
        ("list_files", reading.FOLDERS, reading.NEITHER),
    ]
    assert one.focused_kind == "code" and one.on_screen == 3 and one.behind == 1
    assert one.rounds == 5 and one.rounds_exact
    assert one.other_tools == ("propose_edit",)
    assert one.sent == (reading.ON_SCREEN, reading.FOCUSED) and one.sent_reread == 2


def test_the_rule_at_todays_budget_is_worked_out_from_the_sizes_kept():
    """A row from `before` (no text up front): main.py fits today's budget,
    so the rule would have sent it; one past the budget would not have."""
    screen = _screen(text_budget=0, candidates=["read_file main.py", "read_file big.py"])
    screen["on_screen"].append(
        {"path": "big.py", "kind": "code", "size": prefill.MOST_TEXT_UP_FRONT, "text": True, "picture": False, "runs": 0}
    )
    one = reading.classify(_kept([_tool("read_file", 0, path="main.py"), _tool("read_file", 0, path="big.py")], screen, rule=[]))
    assert _seen(one) == [
        ("read_file", reading.FOCUSED, reading.RULE),
        ("read_file", reading.ON_SCREEN, reading.CANDIDATE),
    ]
    assert one.text_budget == 0


def test_a_decider_asked_about_a_read_it_scored_below_the_threshold_missed_it():
    one = reading.classify(
        _kept(
            [_tool("read_file", 0, path="notes.md"), _tool("read_run_output", 0, path="main.py")],
            decider="jev",
            outcome="decided",
            probabilities={"read_file notes.md": 0.2, "read_run_output main.py": 0.9},
            chosen=["read_run_output main.py"],
        )
    )
    assert _seen(one) == [("read_file", reading.BEHIND, reading.MISSED), ("read_run_output", reading.RUN, reading.SENT)]
    assert one.reads[0].probability == 0.2
    assert one.prefill == "jev" and one.sent == (reading.ON_SCREEN, reading.FOCUSED, reading.RUN)


def test_an_answer_cut_short_is_unfinished_and_not_failed():
    """It may have ended in a round of calls, so a round after its last call
    is not known to have been."""
    one = dataclasses.replace(_kept([_tool("read_file", 0, path="main.py")]), cut_short="stopped")
    assert (reading.classify(one).rounds, reading.classify(one).failed) == (1, False)
    assert reading.classify(dataclasses.replace(one, cut_short=None)).rounds == 2


def test_an_answer_kept_before_parts_kept_their_round_has_its_rounds_told_apart_by_its_words():
    """Words between calls mean a new round; calls with none between them
    may be one round or two, so the count is at least what is given."""
    parts = [
        {"type": "text"},
        _tool("read_file", path="main.py"),
        _tool("read_run_output", path="main.py"),
        {"type": "text"},
        _tool("search_files", pattern="x"),
        {"type": "text"},
    ]
    one = reading.classify(_kept(parts))
    assert [(read.round, read.round_exact) for read in one.reads] == [(0, False), (0, False), (1, False)]
    assert one.rounds == 3 and not one.rounds_exact


def test_an_answer_with_no_screen_kept_has_its_reads_where_unknown():
    kept = reading.Kept(model="m", failure=None, parts=[_tool("read_file", 0, path="main.py"), _tool("read_file", 0, path="sketch.board", picture=True)], on_screen_entries=2, total_ms=900)
    one = reading.classify(kept)
    assert _seen(one) == [
        ("read_file", reading.UNKNOWN_TARGET, reading.UNKNOWN_COVERAGE),
        ("read_file", reading.PICTURE, reading.UNKNOWN_COVERAGE),
    ]
    assert one.prefill == "none kept" and one.focused_kind == "unknown" and one.on_screen == 2 and one.behind is None
    assert reading.Kept(model="m", failure=None, parts=[], on_screen_entries=0, total_ms=0).fixed_text


# -- the evidence for a review ----------------------------------------------------------------


@pytest.mark.skipif(not os.environ.get("EVAL_READING_EVIDENCE"), reason="EVAL_READING_EVIDENCE=1 to print it")
async def test_every_scenario_before_the_prefill_and_with_the_rule(
    test_session: TestSession, test_client: TestClient, test_db: Database
):
    """Prints the report of every scenario, as it was before the prefill and
    with the rule, between markers, for a before-and-after page."""
    from utils.time import now

    for name in ("before", "rule"):
        since = now()
        for scenario in SCENARIOS.values():
            result = await run_scenario(
                scenario, lambda: ScriptedTutor(ScriptPolicy()), test_session, test_client, prefilling=(name, prefill.settings_named(name))
            )
            assert result.passed, result.failed()
        found = await reading.report(test_db.engine, since=since)
        assert found.readings and {one.text_budget for one in found.readings} == {prefill.settings_named(name).most_text}
        print(f"\n=== reading {name} ===\n{found.as_text(each=True)}\n=== json {name} ===\n{found.as_json()}\n=== end {name} ===")
