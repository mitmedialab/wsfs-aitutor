"""The scratch kit: Python of the tutor's own, in a kernel nobody else's.

Offered with every question when the tutor may run code
(`TutorSettings.runs_code`). `run_python` is carried out in the browser, in a
kernel of the tutor's own with an empty folder for files
(`frontend/src/lib/tutor/tools.ts`): it can never read or change the
student's files. `run_file`, which runs a file of the tutor's among a copy of
theirs, is the folders' (`mounts.py`).
"""

from __future__ import annotations

from llms.providers.base import Tool

from .kit import Kit

SYSTEM = """\
- run_python: run Python (numpy, sympy, matplotlib) in a scratch kernel of \
your own -- not the student's -- to check a computation or make a figure \
(plt.show()). When show_graph is offered, prefer it for anything Desmos can \
draw, and use Python for what it cannot: a table of values, a numeric check, \
a plot Desmos cannot do.\
"""
"""What a tutor is told about running Python of its own."""

RUN_PYTHON = Tool(
    name="run_python",
    description=(
        "Run Python in the student's browser (Pyodide: numpy, sympy, matplotlib available), in a "
        "kernel of your own, to make a figure or check a computation. Show figures with "
        "plt.show(). You get back what it printed and the figures. The student sees the figures "
        "in the chat, with the code folded away. On a whiteboard, they can add a figure to it, and "
        "so can you (edit_document: insert an item of type 'image', image = the figure id you are given)."
    ),
    input_schema={
        "type": "object",
        "properties": {
            "code": {"type": "string"},
            "caption": {"type": "string", "description": "What the figure shows, in a few words."},
        },
        "required": ["code", "caption"],
    },
)

KIT = Kit(system=SYSTEM, tools=(RUN_PYTHON,))
