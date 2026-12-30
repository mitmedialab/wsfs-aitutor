#!/usr/bin/env python3
"""A stand-in for Claude, so the tutor can be tried and recorded without a key.

It speaks the one slice of Anthropic's Messages API the backend uses
(`backend/llms/providers/anthropic.py`: `POST /v1/messages` with
`stream: true`) and answers from a script, `script.json` beside this file.
EVERYTHING ELSE IS REAL: the route, the briefing, the tool loop, the server
tools (`read_file`, `read_run_output`, ...), the browser tools (`propose_edit`
draws a real card), the transcript and its tables. Only the words and the
choice of tools come from the script instead of a model.

Run it, then point the backend at it:

    python3 tour/stand-in-model/server.py            # listens on :8787
    # backend/.env
    CLAUDE_API_KEY=stand-in
    ANTHROPIC_BASE_URL=http://localhost:8787

(`tour/demo.sh up` does all of that for you.) The Anthropic SDK reads
`ANTHROPIC_BASE_URL` itself, so nothing in the app knows it is not talking to
Anthropic.

HOW A SCRIPT IS PLAYED. Each scenario has a `when` (a regular expression,
matched case-insensitively against the student's question) and `rounds`. A
question that matches plays its rounds in order, one per request the backend
makes: a round is either a tool call (`tool`, `input`, and optionally `say`
first) or the answer (`say`). The round is chosen by counting the
assistant turns since the question, so the backend's tool loop -- call, result,
next request -- walks the script exactly as it walks a real model. A question
that matches nothing gets `fallback`, which says what it is and lists the
questions it knows.

`{{offered}}` in any `say` is replaced with the tools the backend offered on
that request -- a quick way to see which kits a question got. `{{item:steps}}`
in a tool's input is the id of the first item of that type on the whiteboard
the question carried, as a real model would name it.

IT PLAYS THE DECIDER TOO: the fast model asked, before the tutor is, which
reads a question will need (`backend/llms/tutor/prefill.py`). That request is
told by its system prompt, and answered from `decider` in the script: a
question of the student's and a read that both match a row are given its
probability, and every other read a low one.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
SCRIPT = Path(os.environ.get("STAND_IN_SCRIPT", HERE / "script.json"))
PORT = int(os.environ.get("STAND_IN_PORT", "8787"))
WORDS_PER_CHUNK = 3
SECONDS_PER_CHUNK = float(os.environ.get("STAND_IN_PACE", "0.035"))
"""How fast the words arrive: slow enough to look like streaming on video."""


def load_script() -> dict[str, Any]:
    """Read on every request, so the script can be edited while it runs."""
    return json.loads(SCRIPT.read_text())


def question_and_round(messages: list[dict[str, Any]]) -> tuple[str, int]:
    """The student's question, and how many assistant turns came after it.

    A user message with a `tool_result` block in it is the backend handing back
    what a tool did, not a new question, even with a word of its own after the
    result (`backend/llms/tutor/rounds.py`, `NOTHING_SAID_YET`)."""
    question_at = 0
    for index, message in enumerate(messages):
        if message.get("role") == "user" and not _has_tool_results(message):
            question_at = index
    question = _text(messages[question_at]) if messages else ""
    rounds = sum(1 for m in messages[question_at + 1 :] if m.get("role") == "assistant")
    return question, rounds


def _has_tool_results(message: dict[str, Any]) -> bool:
    content = message.get("content")
    return isinstance(content, list) and any(
        isinstance(block, dict) and block.get("type") == "tool_result" for block in content
    )


def _text(message: dict[str, Any]) -> str:
    content = message.get("content")
    if isinstance(content, str):
        return content
    return "\n".join(
        block.get("text", "") for block in content or [] if isinstance(block, dict) and block.get("type") == "text"
    )


def what_to_do(body: dict[str, Any]) -> dict[str, Any]:
    """This request's round: `{"say": ...}` or `{"tool": ..., "input": ...}`."""
    if str(body.get("system", "")).find("You judge yes-or-no questions") >= 0:
        return {"say": judge(_text(body["messages"][-1]))}
    script = load_script()
    question, round_index = question_and_round(body.get("messages", []))
    offered = [tool["name"] for tool in body.get("tools") or []]
    may_call = bool(offered) and (body.get("tool_choice") or {}).get("type") != "none"

    rounds = script["fallback"]["rounds"]
    asked = _last_paragraph(question)
    for scenario in script["scenarios"]:
        if re.search(scenario["when"], asked, re.IGNORECASE):
            rounds = scenario["rounds"]
            break
    step = dict(rounds[min(round_index, len(rounds) - 1)])
    if "tool" in step and (not may_call or step["tool"] not in offered):
        # The backend took the tool away (a last round, a kit not given):
        # skip to the answer, as a model told "no tools" would.
        step = next((dict(r) for r in rounds[round_index:] if "tool" not in r), {"say": "I can't do that here."})
    if "tool" in step:
        step["input"] = _with_item_ids(step.get("input", {}), question)
    known = "\n".join(f"- {s['example']}" for s in script["scenarios"] if s.get("example"))
    for key in ("say",):
        if key in step:
            step[key] = step[key].replace("{{offered}}", ", ".join(offered) or "none").replace("{{known}}", known)
    return step


def judge(text: str) -> str:
    """The decider's reply: each candidate read's probability, by its key
    (`backend/llms/deciders.py`, `ChatDecider`)."""
    situation, _, questions = text.partition("\n\nThe questions:\n")
    asked = json.loads(situation.split("\n", 1)[1])["the student's latest message"]
    rows = load_script()["decider"]
    return json.dumps(
        {
            key: next(
                (
                    row["probability"]
                    for row in rows
                    if re.search(row["when"], asked, re.IGNORECASE) and re.search(row["read"], read, re.IGNORECASE)
                ),
                0.04,
            )
            for key, read in json.loads(questions).items()
        }
    )


def _with_item_ids(tool_input: dict[str, Any], question: str) -> dict[str, Any]:
    """`tool_input` with each `{{item:TYPE}}` the id of the first item of that
    type in the whiteboard's list, which the question carries."""

    def id_of(match: re.Match[str]) -> str:
        found = re.search(r'"id":\s*"([^"]+)",\s*"type":\s*"' + match.group(1) + '"', question)
        return found.group(1) if found else match.group(0)

    return json.loads(re.sub(r"\{\{item:(\w+)\}\}", id_of, json.dumps(tool_input)))


def _last_paragraph(question: str) -> str:
    """What the student typed. The backend puts it first and the screen's
    context after it, under a `[Where they are, ...]` heading; the context
    says "this student" and "notes" of every question, so it is left out."""
    return question.split("\n\n[", 1)[0].strip()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        sys.stderr.write("stand-in: " + format % args + "\n")

    def do_GET(self) -> None:
        self._json(200, {"ok": True, "script": str(SCRIPT)})

    def do_POST(self) -> None:
        if not self.path.startswith("/v1/messages"):
            self._json(404, {"type": "error", "error": {"type": "not_found_error", "message": self.path}})
            return
        length = int(self.headers.get("content-length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        step = what_to_do(body)
        sys.stderr.write(f"stand-in: {body.get('model')} -> {json.dumps(step)[:160]}\n")
        if not body.get("stream"):
            self._json(400, {"type": "error", "error": {"type": "invalid_request_error", "message": "stream only"}})
            return
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("cache-control", "no-cache")
        self.send_header("connection", "close")
        self.end_headers()
        self._stream(body.get("model", "claude"), step)
        self.close_connection = True

    def _json(self, status: int, payload: dict[str, Any]) -> None:
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _event(self, name: str, data: dict[str, Any]) -> None:
        self.wfile.write(f"event: {name}\ndata: {json.dumps(data)}\n\n".encode())
        self.wfile.flush()

    def _stream(self, model: str, step: dict[str, Any]) -> None:
        self._event(
            "message_start",
            {
                "type": "message_start",
                "message": {
                    "id": f"msg_{uuid.uuid4().hex[:24]}",
                    "type": "message",
                    "role": "assistant",
                    "model": model,
                    "content": [],
                    "stop_reason": None,
                    "stop_sequence": None,
                    "usage": {"input_tokens": 1200, "output_tokens": 1},
                },
            },
        )
        index = 0
        words = 0
        if step.get("say"):
            words += self._text_block(index, step["say"])
            index += 1
        if "tool" in step:
            self._tool_block(index, step["tool"], step.get("input", {}))
            index += 1
        self._event(
            "message_delta",
            {
                "type": "message_delta",
                "delta": {"stop_reason": "tool_use" if "tool" in step else "end_turn", "stop_sequence": None},
                "usage": {"output_tokens": max(1, words)},
            },
        )
        self._event("message_stop", {"type": "message_stop"})

    def _text_block(self, index: int, text: str) -> int:
        self._event("content_block_start", {"type": "content_block_start", "index": index, "content_block": {"type": "text", "text": ""}})
        pieces = re.findall(r"\S+\s*|\s+", text)
        for start in range(0, len(pieces), WORDS_PER_CHUNK):
            chunk = "".join(pieces[start : start + WORDS_PER_CHUNK])
            self._event("content_block_delta", {"type": "content_block_delta", "index": index, "delta": {"type": "text_delta", "text": chunk}})
            time.sleep(SECONDS_PER_CHUNK)
        self._event("content_block_stop", {"type": "content_block_stop", "index": index})
        return len(pieces)

    def _tool_block(self, index: int, name: str, tool_input: dict[str, Any]) -> None:
        self._event(
            "content_block_start",
            {
                "type": "content_block_start",
                "index": index,
                "content_block": {"type": "tool_use", "id": f"toolu_{uuid.uuid4().hex[:24]}", "name": name, "input": {}},
            },
        )
        self._event(
            "content_block_delta",
            {"type": "content_block_delta", "index": index, "delta": {"type": "input_json_delta", "partial_json": json.dumps(tool_input)}},
        )
        self._event("content_block_stop", {"type": "content_block_stop", "index": index})


if __name__ == "__main__":
    load_script()  # fail now, not on the first question, if it does not parse
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    sys.stderr.write(f"stand-in model on http://localhost:{PORT}, playing {SCRIPT}\n")
    server.serve_forever()
