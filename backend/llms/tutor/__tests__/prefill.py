"""What goes with a question before the tutor sees it (`prefill.py`).

The rule sends the text files on screen, the focused one first, while they
fit. A decider is asked about everything else the tutor could read here,
one yes/no question each; what it says yes to goes too, most probable
first, while it fits. One that is late or fails leaves the rule's reads
alone. These are the parts that need no database; `screen.py`'s tests show
them together, through `build_up_front_context`.
"""

from __future__ import annotations

import asyncio
from typing import Any
from uuid import uuid4

import pytest

from llms.deciders import DecisionError, Judgment
from llms.tutor import prefill
from llms.tutor.contract import EditorView, ScreenFile, UserQuery
from llms.tutor.prefill import Candidate, Inputs, Read
from llms.tutor.tutor import ChatMessage
from wsfs.minted import mint

INK = {"id": "shape:i", "type": "ink", "x": 0, "y": 0, "w": 10, "h": 10}
NOTE = {"id": "shape:n", "type": "note", "text": "y = 2x + 1"}


def _code(path: str, runs: int = 0) -> ScreenFile:
    return ScreenFile(entry=uuid4(), path=path, editor=EditorView(kind="code", execution_ids=[uuid4() for _ in range(runs)]))


def _query(*files: ScreenFile, **more: Any) -> UserQuery:
    return UserQuery(message_id=mint(), text="?", files_on_screen=list(files), **more)


def test_the_rule_sends_text_files_whole_while_they_fit_the_focused_one_first():
    assert prefill.rule_for_text([("main.py", 900), ("big.py", 20_000), ("util.py", 300)]) == ("main.py", "util.py")
    assert prefill.rule_for_text([("a.py", 7_000), ("b.py", 6_000)], most=12_000) == ("a.py",)
    assert prefill.rule_for_text([("empty.py", 0)]) == (), "an empty file goes as its line, which says so"


def test_what_a_decider_says_yes_to_goes_most_probable_first_while_it_fits():
    files = [Candidate(Read("read_file", f"{name}.py"), name, characters=6_000) for name in ("a", "b", "c", "d")]
    picture = Candidate(Read("read_board", "x.board", picture=True), "picture", pictures=1)
    probabilities = {"read_file a.py": 0.4, "read_file b.py": 0.9, "read_file c.py": 0.2, "read_file d.py": 0.8, picture.read.key: 0.5}

    chosen = prefill.pick([*files, picture], probabilities, threshold=0.35, most_characters=13_000)
    assert [one.read.key for one in chosen] == ["read_file b.py", "read_file d.py", "read_board x.board picture"], (
        "c is below the threshold, a no longer fits"
    )
    assert prefill.pick([picture], {picture.read.key: 0.9}, 0.35, most_pictures=0) == ()
    assert prefill.pick(files, {}, 0.35) == (), "nothing answered, nothing sent"


def test_a_decider_is_asked_about_what_the_rule_does_not_send_most_likely_first():
    query = _query(
        _code("main.py", runs=1),
        _code("big.py"),
        _code("main.py"),
        focused_path="main.py",
        background_tab_paths=["notes.md", "main.py", "logo.png"],
    )
    inputs = Inputs(
        query=query,
        boards=[("graph.board", {"items": [NOTE]}, "a" * 64), ("blank.board", {"items": []}, "b" * 64)],
        documents=[("deck.cards", "a deck", 900, None)],
        files={
            "main.py": ("text", "text/x-python", 400),
            "big.py": ("text", "text/x-python", 40_000),
            "notes.md": ("text", "text/markdown", 120),
            "logo.png": ("blob", "image/png", 5_000),
            "README.md": ("text", "text/markdown", 800),
            "data.bin": ("blob", "application/octet-stream", 10),
            **{f"lib/{n}.py": ("text", "text/x-python", 100 + n) for n in range(10)},
        },
        starter_metadata={"main.py": "README.md"},
        whole=frozenset({"graph.board"}),
        texts=frozenset({"main.py"}),
    )
    keys = [one.read.key for one in prefill.candidates(inputs)]
    assert keys[:7] == [
        "read_board graph.board picture",
        "read_document deck.cards",
        "read_file big.py",
        "read_run_output main.py",
        "read_file README.md",
        "read_file notes.md",
        "read_file logo.png",
    ], keys
    assert keys[7:] == [f"read_file lib/{n}.py" for n in range(prefill.MOST_OTHER_FILES)], (
        "the smallest of the rest, and never a file that is not text or a picture"
    )
    big = next(one for one in prefill.candidates(inputs) if one.read.path == "big.py")
    assert big.about == "the text of big.py (40,000 characters), open on their screen"
    assert big.characters == 24_000, "as much as read_file shows at once"


def test_each_candidate_is_one_question_whose_key_says_nothing_of_the_files():
    candidates = [Candidate(Read("read_file", "notes.md"), "the text of notes.md (120 characters), open in a tab behind")]
    [(key, question)] = prefill.questions_for(candidates).items()
    assert key == "q0"
    assert question.instructions == (
        "The tutor would answer the student's latest message better after seeing"
        " the text of notes.md (120 characters), open in a tab behind."
    )
    assert question.true == prefill.READ_YES and question.false == prefill.READ_NO


def test_a_decider_sees_the_question_the_last_lines_before_it_and_where_they_are():
    long = "word " * 200
    conversation = [
        ChatMessage(role="system", text="You are a tutor."),
        ChatMessage(role="user", text="zero"),
        ChatMessage(role="assistant", text="a"),
        ChatMessage(role="user", text="first"),
        ChatMessage(role="assistant", text=long),
        ChatMessage(role="user", text="second"),
        ChatMessage(role="assistant", text="ok"),
        ChatMessage(role="user", text="is my graph right?"),
    ]
    state = prefill.state_for("is my graph right?", conversation, "On their screen: graph.board", ["the text of main.py"])
    assert state["the student's latest message"] == "is my graph right?"
    first, cut, *rest = state["the conversation before it"]
    assert (first, rest) == ("student: first", ["student: second", "tutor: ok"]), "the last four lines, not the question"
    assert cut.startswith("tutor: word word") and cut.endswith("…")
    assert len(cut) == len("tutor: ") + prefill.MOST_RECENT_CHARACTERS
    assert state["where the student is"] == "On their screen: graph.board"
    assert state["what the tutor already has with the message"] == ["the text of main.py"]
    assert "the conversation before it" not in prefill.state_for("hi", [ChatMessage(role="user", text="hi")], "", [])


class _Decider:
    def __init__(self, probabilities: dict[str, float] | None = None, wait: float = 0.0, error: Exception | None = None):
        self.name = "test"
        self.probabilities = probabilities or {}
        self.wait = wait
        self.error = error

    async def judge(self, state: Any, questions: Any) -> Judgment:
        await asyncio.sleep(self.wait)
        if self.error is not None:
            raise self.error
        return Judgment(probabilities=self.probabilities, model="test-1")


CANDIDATES = [
    Candidate(Read("read_file", "notes.md"), "notes"),
    Candidate(Read("read_board", "graph.board", picture=True), "picture", pictures=1),
]


async def test_a_judgment_comes_back_by_read_and_a_key_nobody_asked_is_dropped():
    outcome, judgment, error = await prefill.decide(_Decider({"q0": 0.9, "q1": 0.1, "q7": 1.0, "x": 1.0}), {}, CANDIDATES, 1.0)
    assert (outcome, error) == ("decided", None)
    assert judgment is not None and judgment.probabilities == {"read_file notes.md": 0.9, "read_board graph.board picture": 0.1}


async def test_a_decider_past_the_deadline_is_late_and_one_that_fails_has_failed():
    assert await prefill.decide(_Decider(wait=1.0), {}, CANDIDATES, 0.05) == ("late", None, None)
    assert await prefill.decide(_Decider(error=DecisionError("402: no credits")), {}, CANDIDATES, 1.0) == (
        "failed",
        None,
        "402: no credits",
    )
    outcome, _, error = await prefill.decide(_Decider(error=KeyError("q0")), {}, CANDIDATES, 1.0)
    assert outcome == "failed" and error == "KeyError: 'q0'", "a bug in a decider never fails a question"


@pytest.mark.parametrize("setting", [prefill.RULE_ONLY])
def test_by_default_there_is_no_decider_and_the_rule_alone_goes(setting: prefill.Settings):
    assert setting.decider is None
    assert (setting.deadline, setting.threshold) == (prefill.DEADLINE_SECONDS, prefill.THRESHOLD) == (1.0, 0.35)


@pytest.mark.parametrize(
    "read",
    [
        Read("read_file", "main.py"),
        Read("read_file", "notes/a b.md"),
        Read("read_board", "left.board"),
        Read("read_board", "left.board", picture=True),
        Read("read_document", "deck.cards", picture=True),
        Read("read_run_output", "main.py"),
    ],
)
def test_a_read_is_known_again_by_the_key_its_record_keeps(read: Read):
    assert Read.from_key(read.key) == read


def test_a_key_that_names_no_read_is_no_read_and_only_a_board_or_document_has_a_picture():
    assert Read.from_key("write_file main.py") is None
    assert Read.from_key("read_file") is None
    assert Read.from_key("read_file my picture") == Read("read_file", "my picture")


def test_what_is_kept_is_each_read_by_entry_and_run_the_rules_first_and_what_went_is_said():
    """By entry and run, never by path: a read whose path names no entry,
    or a run's output with no run, has nothing to point at and is left out.
    A picture is a board's or an image file's. A read that could not be
    made did not go, and a candidate a decider said no to is kept, unsent."""
    main, board, photo, notes, helpers, run = (uuid4() for _ in range(6))
    record = prefill.Record(
        outcome="decided",
        rule=("read_file main.py", "read_board left.board", "read_board left.board picture"),
        asked=("read_file photo.png", "read_run_output main.py", "read_file notes.md", "read_file helpers.py", "read_file gone.py"),
        probabilities={"read_file photo.png": 0.9, "read_run_output main.py": 0.8, "read_file notes.md": 0.7, "read_file helpers.py": 0.1},
        chosen=("read_file photo.png", "read_run_output main.py", "read_file notes.md"),
        made=frozenset({"read_file main.py", "read_board left.board", "read_file photo.png", "read_run_output main.py", "read_file notes.md"}),
        entries={"main.py": main, "left.board": board, "photo.png": photo, "notes.md": notes, "helpers.py": helpers},
        images=frozenset({"photo.png"}),
        runs={"main.py": run},
    )
    assert [(one.entry, one.execution, one.picture, one.rule, one.sent, one.probability) for one in prefill.kept_reads(record)] == [
        (main, None, False, True, True, None),
        (board, None, False, True, True, None),
        (board, None, True, True, False, None),
        (photo, None, True, False, True, 0.9),
        (main, run, False, False, True, 0.8),
        (notes, None, False, False, True, 0.7),
        (helpers, None, False, False, False, 0.1),
    ], "the board's picture was never taken, so it did not go; gone.py names no entry"
    assert [(one.entry, one.execution, one.picture) for one in prefill.sent_reads(record)] == [
        (main, None, False),
        (board, None, False),
        (photo, None, True),
        (main, run, False),
        (notes, None, False),
    ]
    assert prefill.sent_reads(prefill.Record(outcome="rule")) == []
