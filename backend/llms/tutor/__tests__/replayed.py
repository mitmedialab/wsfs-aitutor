"""How the earlier conversation is given to the model with a new question.

No model and no database: `_replay` is handed the turns `_read_earlier_turns` read, and
the last tests hand what it makes to each provider's own converter.
"""

from types import SimpleNamespace
from typing import Any

from llms.providers import anthropic, google, openai, openrouter
from llms.tutor import tutor as tutoring
from llms.tutor.llm import _messages
from llms.tutor.conversation import REPLAYED_RESULT, EarlierTurn, _replay
from llms.tutor.tutor import ChatMessage


def tool(name: str, input: dict, ok: bool = True, text: str = "done", **result) -> dict:
    """A tool part as `ChatAnswer.parts` records it."""
    return {
        "type": "tool",
        "id": f"{name}:0",
        "name": name,
        "input": input,
        "result": {"ok": ok, "text": text, **result},
    }


def words(text: str) -> dict:
    return {"type": "text", "text": text}


FIVE = {"edits": [{"op": "set", "path": "retries", "value": 5}]}
EDITED = [
    words("I'll set it."),
    tool("edit_document", FIVE, text="set retries: done"),
    words("Done -- retries is now 5."),
]


def lines(messages: list[ChatMessage]) -> list[tuple]:
    """Each line as (role, text, calls, answers, failed), for comparing."""
    return [
        (one.role, one.text, [(c.id, c.name) for c in one.calls], one.call_id, one.is_error)
        for one in messages
    ]


def test_an_answer_that_used_tools_is_replayed_with_its_calls():
    """Its words alone taught one model to say "Done" and call nothing."""
    out = _replay(
        [EarlierTurn("Set retries to 5", "I'll set it.Done -- retries is now 5.", EDITED)],
        ChatMessage(role="user", text="And the name?"),
    )
    assert lines(out) == [
        ("user", "Set retries to 5", [], None, False),
        ("assistant", "I'll set it.", [("earlier_1", "edit_document")], None, False),
        ("tool", "set retries: done", [], "earlier_1", False),
        ("assistant", "Done -- retries is now 5.", [], None, False),
        ("user", "And the name?", [], None, False),
    ]
    assert out[1].calls[0].input == FIVE


def test_calls_made_together_are_answered_together_in_order():
    parts = [
        tool("list_files", {}),
        tool("read_file", {"path": "a.py"}, text="print(1)"),
        words("It prints 1."),
    ]
    out = _replay([EarlierTurn("What does a.py do?", "It prints 1.", parts)], ChatMessage(role="user", text="ok"))
    assert lines(out)[1:4] == [
        ("assistant", "", [("earlier_1", "list_files"), ("earlier_2", "read_file")], None, False),
        ("tool", "done", [], "earlier_1", False),
        ("tool", "print(1)", [], "earlier_2", False),
    ]


def test_the_ids_are_new_and_never_repeat():
    """Each provider's own ids were recorded; they repeat across answers and
    one provider's need not be valid for another."""
    one = [tool("read_file", {"path": "a.py"}), words("Read it.")]
    out = _replay([EarlierTurn("1", "Read it.", one), EarlierTurn("2", "Read it.", one)], ChatMessage(role="user", text="3"))
    assert [call.id for line in out for call in line.calls] == ["earlier_1", "earlier_2"]
    assert [line.call_id for line in out if line.role == "tool"] == ["earlier_1", "earlier_2"]


def test_a_failed_call_is_replayed_as_failed():
    parts = [tool("propose_edit", {"path": "a.py"}, ok=False, text="no such file"), words("Hm.")]
    out = _replay([EarlierTurn("fix it", "Hm.", parts)], ChatMessage(role="user", text="?"))
    assert lines(out)[2] == ("tool", "no such file", [], "earlier_1", True)


def test_a_long_result_is_cut_and_its_pictures_are_said_but_not_kept():
    parts = [tool("view_document", {}, text="x" * (REPLAYED_RESULT + 50), images=["sha1", "sha2"]), words("I see.")]
    result = _replay([EarlierTurn("look", "I see.", parts)], ChatMessage(role="user", text="?"))[2]
    assert result.text.startswith("x" * REPLAYED_RESULT + "…(cut")
    assert "x" * (REPLAYED_RESULT + 1) not in result.text
    assert result.text.endswith("(2 pictures with this, not kept)")
    assert result.images == ()


def test_an_answer_in_words_alone_is_one_line_and_one_that_never_finished_is_left_out():
    out = _replay(
        [EarlierTurn("hi", "Hello!", None), EarlierTurn("Set retries to 5", None, EDITED)],
        ChatMessage(role="user", text="Hello?"),
    )
    assert [(one.role, one.text) for one in out] == [
        ("user", "hi"),
        ("assistant", "Hello!"),
        ("user", "Set retries to 5"),
        ("user", "Hello?"),
    ]


def test_one_stopped_before_it_said_a_word_is_replayed_with_what_it_had_done():
    """Its call may have changed a file."""
    parts = [tool("propose_edit", {"path": "a.py"}, text="applied")]
    out = _replay([EarlierTurn("Make it five", "", parts)], ChatMessage(role="user", text="Thanks"))
    assert lines(out)[1:] == [
        ("assistant", "", [("earlier_1", "propose_edit")], None, False),
        ("tool", "applied", [], "earlier_1", False),
        ("user", "Thanks", [], None, False),
    ]


def test_words_that_are_only_blank_are_left_out():
    """A model often says a line break or two between calls, and may be stopped
    after no more than that. Anthropic refuses a request with blank text in it,
    so replayed, one such answer refused every later question."""
    parts = [tool("read_file", {}, text="x = 1"), words("\n\n"), tool("propose_edit", {}, text="applied"), words("\n")]
    out = _replay([EarlierTurn("Fix it", "\n\n\n", parts), EarlierTurn("And?", "\n", None)], ChatMessage(role="user", text="Thanks"))
    assert [(one.role, one.text, len(one.calls)) for one in out] == [
        ("user", "Fix it", 0),
        ("assistant", "", 1),
        ("tool", "x = 1", 0),
        ("assistant", "", 1),
        ("tool", "applied", 0),
        ("user", "And?", 0),
        ("user", "Thanks", 0),
    ]


def test_the_question_being_asked_keeps_its_pictures():
    picture = tutoring.Image(name="editor.png", mime="image/png", data=b"png")
    out = _replay([EarlierTurn("hi", "Hello!", None)], ChatMessage(role="user", text="this?", images=(picture,)))
    assert out[-1] == ChatMessage(role="user", text="this?", images=(picture,))


# -- as the providers are given it --------------------------------------------------


def replayed_messages() -> list:
    messages = [
        ChatMessage(role="system", text="You are a tutor."),
        *_replay(
            [
                EarlierTurn("Set retries to 5", "I'll set it.Done.", EDITED),
                EarlierTurn("And look again", "Same.", [tool("view_document", {}, ok=False, text="gone"), words("Same.")]),
            ],
            ChatMessage(role="user", text="And the name?"),
        ),
    ]
    return _messages(messages)


def test_a_replayed_call_goes_to_the_library_as_its_own_turns_do():
    """`tool_calls` in OpenAI's shape and a `tool` message per result --
    what every provider already reads back from a turn another one made."""
    messages = replayed_messages()
    assert [m["role"] for m in messages] == [
        "system", "user", "assistant", "tool", "assistant", "user", "assistant", "tool", "assistant", "user",
    ]
    assert messages[2]["tool_calls"] == [
        {"id": "earlier_1", "type": "function", "function": {"name": "edit_document", "arguments": '{"edits": [{"op": "set", "path": "retries", "value": 5}]}'}}
    ]
    assert messages[3] == {"role": "tool", "tool_call_id": "earlier_1", "content": "set retries: done"}
    assert messages[7] == {"role": "tool", "tool_call_id": "earlier_2", "content": "gone", "is_error": True}
    assert "tool_calls" not in messages[4]


def test_anthropic_is_given_tool_use_and_tool_result_blocks():
    # Read as the plain data it is sent as, not as the SDK's message types.
    out: list[Any] = list(anthropic._to_tool_messages(SimpleNamespace(messages=replayed_messages())))  # type: ignore[arg-type]
    assert [m["role"] for m in out] == ["user", "assistant", "user", "assistant", "user", "assistant", "user", "assistant", "user"]
    assert out[1]["content"][-1] == {"type": "tool_use", "id": "earlier_1", "name": "edit_document", "input": FIVE}
    assert out[2]["content"][0]["type"] == "tool_result" and out[2]["content"][0]["tool_use_id"] == "earlier_1"
    assert out[6]["content"][0].get("is_error") is True
    # An assistant line with no words is its calls alone: no empty text block.
    assert [block["type"] for block in out[5]["content"]] == ["tool_use"]


def test_gemini_is_given_function_calls_and_their_responses():
    system, contents = google._contents(replayed_messages())
    assert system == "You are a tutor."
    calls = [part.function_call.name for content in contents for part in content.parts or [] if part.function_call]
    answers = [part.function_response for content in contents for part in content.parts or [] if part.function_response]
    assert calls == ["edit_document", "view_document"]
    assert [(a.name, a.response) for a in answers] == [
        ("edit_document", {"output": "set retries: done"}),
        ("view_document", {"error": "gone"}),
    ]


def test_openai_is_given_function_call_items_and_their_outputs():
    items = openai.response_input(replayed_messages())
    calls = [item for item in items if item.get("type") == "function_call"]
    outputs = [item for item in items if item.get("type") == "function_call_output"]
    assert [(c["call_id"], c["name"]) for c in calls] == [("earlier_1", "edit_document"), ("earlier_2", "view_document")]
    assert [(o["call_id"], o["output"]) for o in outputs] == [("earlier_1", "set retries: done"), ("earlier_2", "ERROR: gone")]


def test_openrouter_is_given_tool_calls_and_tool_messages():
    out = openrouter.chat_messages(replayed_messages())
    assert [m["role"] for m in out] == [
        "system", "user", "assistant", "tool", "assistant", "user", "assistant", "tool", "assistant", "user",
    ]
    assert out[6]["content"] is None and out[6]["tool_calls"][0]["id"] == "earlier_2"
    assert out[7] == {"role": "tool", "tool_call_id": "earlier_2", "content": "ERROR: gone"}

