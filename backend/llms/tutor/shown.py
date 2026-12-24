"""How a file, a run's output or anything else long is written out for the
model: marked where it starts and stops, and cut to a length it can read."""

from __future__ import annotations

from typing import Any, Iterable


def fence(name: str, body: str) -> str:
    """A file, marked so a model can tell where it starts and stops.

    Backticks counted rather than assumed: a markdown file containing a fence
    would otherwise close ours, and everything after it would read as prose.
    """
    longest = 0
    run = 0
    for character in body:
        run = run + 1 if character == "`" else 0
        longest = max(longest, run)
    fence = "`" * max(3, longest + 1)
    return f"{name}\n{fence}\n{body}\n{fence}"


MOST_CHARACTERS = 12_000
"""How much of one long text `abridge` keeps by default -- roughly 3,000
tokens. A ceiling on the pathological case (the output of a loop that printed
for a minute) rather than a budget the ordinary case lives within."""


def abridge(text: str, name: str, most: int = MOST_CHARACTERS) -> str:
    """`text`, with the middle removed if it is too long to send.

    THE MIDDLE, KEEPING BOTH ENDS. A file's top says what it imports and what
    it defines; its bottom is usually what the student just typed. Truncating
    at the end would throw away the half most likely to hold the bug, so what
    goes is the part in between.

    AND IT SAYS WHAT IT DROPPED, by line number. A model that has been told
    exactly which lines are missing can ask for those lines; one handed a
    silently shortened file cannot tell the difference between code that is
    absent and code that was never written, and will confidently explain the
    wrong program. The marker is the whole point of this function -- the saving
    is incidental.
    """
    if len(text) <= most:
        return text

    lines = text.splitlines()
    half = most // 2

    def keep_lines(over: Iterable[str]) -> list[str]:
        length, kept_lines = 0, []
        for line in over:
            length += len(line) + 1
            if length > half:
                break
            kept_lines.append(line)
        return kept_lines

    head = keep_lines(lines)
    tail = keep_lines(reversed(lines))
    tail.reverse()

    if not head and not tail:
        """ONE LINE, LONGER THAN THE WHOLE BUDGET -- a minified file, or a
        program that printed without newlines. There is no middle to cut, so
        the cut is made mid-line and said so."""
        return (
            text[:most]
            + f"\n{_ELISION} the rest of {name} ({len(text) - most:,} more"
            " characters, no line breaks to cut on). Ask the student to show"
            " the part you need."
        )

    first, last = len(head) + 1, len(lines) - len(tail)
    elided_characters = len("\n".join(lines[len(head) : last]))
    return "\n".join(
        [
            *head,
            f"{_ELISION} lines {first:,}-{last:,} of {len(lines):,} in {name}"
            f" ({elided_characters:,} characters). If you need this part, ask the student to"
            " show it -- name the file and the line numbers.",
            *tail,
        ]
    )


_ELISION = "... [PYTUTOR ABRIDGED]"
"""Deliberately unlike anything a student writes, and it names this program so
that a model meeting it cannot read it as a comment somebody left in the
code."""


def describe_outputs(outputs: Iterable[Any]) -> str:
    """Whatever the kernel produced, as text.

    Opaque to this server -- see `Execution.outputs` -- so it is rendered
    rather than interpreted: a dict with a `text` in it is almost always the
    interesting part, and anything else is shown as it stands. An error is its
    name and message on one line, which is all `last_line` keeps of it.
    """
    lines: list[str] = []
    for output in outputs:
        if isinstance(output, str):
            lines.append(output)
        elif isinstance(output, dict) and output.get("output_type") == "error":
            message = " ".join(str(output.get("evalue") or "").split())
            lines.append(": ".join(filter(None, (str(output.get("ename") or "Error"), message))))
        elif isinstance(output, dict):
            text = output.get("text") or output.get("data") or output
            lines.append(text if isinstance(text, str) else repr(text))
        else:
            lines.append(repr(output))
    return "\n".join(lines).strip()


def last_line(output: str) -> str:
    """The last line a run printed that says anything: a traceback's error."""
    for line in reversed(output.splitlines()):
        if line.strip():
            return line.strip()[:200]
    return "(it printed nothing)"
