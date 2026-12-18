"""A kit: tools of one kind, and what the tutor is told about them.

THE TUTOR IS ONE, ITS KITS MANY. Every question is answered by the same tutor
(`briefing.py`); what it can do depends on what is on the student's screen
and on the course's settings, and each of those adds a kit:

| kit | module | when |
| --- | --- | --- |
| the student's workspace: read, point, offer changes | `workspace.py` | always |
| a whiteboard | `board.py` | a board is on screen |
| a structured document | `document.py` | a structured document is on screen |
| Python of its own | `scratch.py` | `TutorSettings.runs_code` |
| the folders beside the work | `mounts.py` | always; notes and `run_file` by the settings |

A kit says how to USE its tools and how to read what it shows. It never says
how to teach, or what the subject is: that is the course's and the
activity's to say (`TUTOR.md`), and the default's when they say nothing.
"""

from __future__ import annotations

from dataclasses import dataclass

from llms.providers.base import Tool


@dataclass(frozen=True)
class Kit:
    """Tools of one kind and what the tutor is told about them."""

    system: str
    """Said once, among the system prompts, with every question that has
    the kit."""

    tools: tuple[Tool, ...]
    """In the order the model is given them."""
