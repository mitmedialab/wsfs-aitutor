"""The structured-document kit: its tools, and how to read each format.

A person works on a flashcard deck, a beat, a circuit, a molecule, a notebook,
a reading, a matrix or a JSON file in an editor made for it -- cards to flip, a grid to
click, parts to wire, atoms to bond, cells to run. Every one of those is a
FILE OF JSON TEXT underneath, and the editor is a view of that text. Models
are good at exactly that text, so the tutor is given the same document twice:
the JSON itself, to read and change by path, and what the person sees -- the
document in words, and a picture of the editor.

Offered with a question that has a structured document among its files on
screen (`UserQuery.files_on_screen`, `EditorView.kind` its format), beside
every other kit (`briefing.py`) -- the board's too, when a board is on screen
beside it. It says how to read and change each format -- never how to teach,
or what the subject is.

The question says what each document is and how big (`brief`), and carries
small ones whole. The tutor reads the rest with `read_document`
(`describe_document`, and the picture taken when the person asked), carried
out on the server from what the question carried: see `screen.py`. When
more than one document is on screen, each tool here takes the one it means
as `file_path`, as the board's do (`screen.resolve_file_path`). Every
other tool here is carried out in the browser, through the document's own
model, so a change the tutor makes merges with the person's typing exactly
as a second person's would, appears in their editor as it is made, and can
be taken back on its own with one button. See `frontend/src/lib/documents/registry.svelte.ts`.
`edit_document` is offered only when the tutor may change the student's work
(`TutorSettings.changes`).
"""

from __future__ import annotations

from collections.abc import Iterable

from llms.providers.base import Tool

from .kit import Kit

INTRODUCTION = """\
A STRUCTURED DOCUMENT IS ON THEIR SCREEN, in an editor made for it. Each \
question lists the files on their screen, and says which each document is and \
how big; a small one comes with it whole, as read_document gives it: do not \
read it again. When more than one document is on their screen, name the one \
you mean with file_path in every document tool.
- read_document: the document as it was when they asked -- described in words \
the way its editor shows it, and the file's JSON text (which is the document \
-- the editor only draws it); with picture: true, also the picture of the \
editor exactly as the student saw it.
- view_document: the same, as it is now, with a fresh picture (after you or \
they changed it).

Talk about the document the way the student sees it ("your third card", "the \
hi-hat on the off-beats", "the second cell"), not in paths or JSON, unless \
they are looking at the JSON themselves.

The formats:"""
"""What a tutor is told about documents, before the formats on screen."""

FORMATS: dict[str, str] = {
    "cards": """\
- cards (a flashcard deck): {title, about, cards: [{id, front, back, hint, \
box, seen, missed, by}]}. `box` is the Leitner box, 1 (still learning) to 5 \
(knows it); seen/missed count their self-graded study. Cards with a high \
`missed` or a low box are what they find hard. A card you add needs a fresh \
short `id` and "by": "tutor", box 1, seen 0, missed 0. Good cards ask one \
thing, in the student's own terms, and make them recall rather than recognize.""",
    "beat": """\
- beat (a step sequencer): {title, tempo, length, scale, root, tracks: [{id, \
name, sound, volume, mute, steps}]}. Drum sounds (kick, snare, hat, clap) \
have steps of 1/0; melodic sounds (bass, lead, pluck) have a scale degree \
(0-7, counted up the scale from the root) or null for a rest -- every note is \
in the scale, so nothing can sound wrong. Step i is a 16th note; steps 0, 4, \
8, 12 are the beats.""",
    "circuit": """\
- circuit (a DC breadboard, solved live): {title, notes, parts: [{id, kind, \
from, to, value, closed, label, by}]}. kind is wire, battery, resistor, bulb, \
switch, ammeter or voltmeter; from/to are grid points [column, row] (columns \
0-13, rows 0-8). Parts that end on the same point are connected -- there are \
no other links, so to connect a part, put its end on another part's point. \
value is volts for a battery (from is its - end, to its +) and ohms for a \
resistor or bulb; closed is a switch's state. The description gives the \
NODES (points joined by wire) and the solved current, voltage and power of \
every part, and names shorts and open loops: reason from it, it is exact. A \
part you add needs a fresh short id and "by": "tutor".""",
    "notebook": """\
- notebook (Jupyter): cells[i] has cell_type, source (the code or markdown), \
outputs. Edit a cell's source with set on `cells[i].source` (a string); add a \
cell with insert into `cells` of {"cell_type": "code", "source": "..."}. You \
cannot run the student's cells; ask them to.""",
    "molecule": """\
- molecule (a molecular model kit): {name, notes, atoms: [{id, element, x, \
y, charge, by}], bonds: [{id, a, b, order, by}]}. Bonds name two atoms by \
id; order is 1, 2 or 3. Hydrogens are atoms like any other. x is right and \
y down on a 720x440 canvas; a bonded neighbor sits about 50 away. The \
description gives the formula, each atom's bonds and lone pairs, and every \
atom whose bonds do not add up -- that is where a Lewis structure is wrong. \
To add an atom with a bond, insert into `atoms` and into `bonds` in one call, \
both with "by": "tutor" and fresh short ids. Removing an atom: remove its \
bonds too, in the same call.""",
    "reading": """\
- reading (an interactive reading): {title, blocks: [{id, kind, text, \
prompt, options: [{text, correct, why}], expected, answer, checked}]}. kind \
is text (the reading itself, in `text`) or an exercise: choice, multi \
(select all), short or code. The student's answer is `answer`: option \
letters for choice and multi ("b", "a,c"), else what they wrote. The \
description lists each exercise with its answer and whether it is right. An \
exercise's answer is the student's: never fill one in.""",
    "matrix": """\
- matrix (a 2D linear transformation, drawn): {title, notes, matrix: [[a, \
b], [c, d]], vectors: [{id, label, x, y, by}]}. matrix is row by row, as \
np.array takes it, so its COLUMNS are where i-hat and j-hat land. Each \
vector is drawn where it starts and where the matrix sends it. The \
description gives the determinant, the trace, the eigenvalues and \
eigenvectors, the inverse and every vector's image, all computed: use those \
numbers. A vector you add needs a fresh short id and "by": "tutor".""",
    "json": """\
- json: any JSON; edit what they ask about, keep its shape.""",
}
"""How to read each format, by its `EditorView.kind`, in the order they are told."""


def system(formats: Iterable[str] | None = None) -> str:
    """What a tutor is told about documents, with every question that has one
    on screen: how to read each of `formats` (the kinds on screen), in
    `FORMATS`' order; every format with None. A kind it knows nothing of
    (a format newer than this server) is told of as JSON.

    ONLY THE FORMATS ON SCREEN, so a question with a notebook open does not
    carry how to read a beat, a circuit and a molecule. The text for one set
    of formats is always the same, so it still makes a stable prefix for the
    provider's cache across a session's questions."""
    wanted = set(FORMATS) if formats is None else set(formats)
    if wanted - set(FORMATS):
        wanted.add("json")
    return "\n".join([INTRODUCTION, *(text for name, text in FORMATS.items() if name in wanted)])


SYSTEM = system()
"""What a tutor is told about documents when every format is described."""

CHANGES_SYSTEM = """\
To change the document:
- edit_document: change it, by JSON path -- `cards[2].back`, \
`tracks[0].steps[4]`, `cells[1].source`. Each edit is one of: set (a value), \
insert (into a list, at `index`, default the end), add (a key to an object), \
remove, move (a list item `from` an index `to` another). Made, your changes \
appear in their editor, merge with whatever they are typing, and they can \
undo yours with one button. Make one call with all the edits that belong \
together; once made, you get back what each did and the document as it now \
is.
- Only edit_document changes the document; writing that you changed it does \
not. When you mean to change it, call edit_document in that same reply. \
Change a little at a time, and say what you changed in a sentence.\
"""
"""What a tutor is told about changing the document, when it may."""

CHANGE_TOOLS = ("edit_document",)
"""The tool that changes the student's document."""

_FILE_PATH = {
    "file_path": {
        "type": "string",
        "description": "The document's path, as the question lists it. Needed when more than one document is on their screen.",
    },
}
"""Which document a tool means: optional, so an earlier call without it, replayed, is still a call."""

_PATH = {
    "description": "A JSON path: `cards[2].back`, `tracks[0].steps[4]`, or a list of keys and indexes.",
    "anyOf": [
        {"type": "string"},
        {"type": "array", "items": {"anyOf": [{"type": "string"}, {"type": "integer"}]}},
    ],
}

TOOLS: list[Tool] = [
    Tool(
        name="read_document",
        description=(
            "A document on their screen as it was when the student asked: the document in words, as their "
            "editor showed it, and its JSON text. With picture: true, also the picture of their "
            "editor taken then."
        ),
        input_schema={
            "type": "object",
            "properties": {
                **_FILE_PATH,
                "picture": {
                    "type": "boolean",
                    "description": "Also the picture of their editor taken when they asked. Default false.",
                },
            },
        },
    ),
    Tool(
        name="view_document",
        description=(
            "Look at a document on their screen as it is now, after you or they changed it: its JSON text, "
            "the document in words, and a fresh picture of the editor the student sees."
        ),
        input_schema={"type": "object", "properties": {**_FILE_PATH}},
    ),
    Tool(
        name="edit_document",
        description=(
            "Change a document on their screen by JSON path, through the student's own editor: the edits "
            "are applied in order, each the smallest change there is, and merge with their typing. "
            "Offered to the student to apply, unless they let you change their files without asking: "
            "the result says which, and once made, what each edit did and the document as it now is."
        ),
        input_schema={
            "type": "object",
            "properties": {
                **_FILE_PATH,
                "edits": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "op": {"type": "string", "enum": ["set", "insert", "add", "remove", "move"]},
                            "path": _PATH,
                            "value": {"description": "For set, insert and add: any JSON value."},
                            "index": {"type": "integer", "description": "For insert: where (default: the end)."},
                            "key": {"type": "string", "description": "For add: the new key."},
                            "from": {"type": "integer", "description": "For move."},
                            "to": {"type": "integer", "description": "For move."},
                        },
                        "required": ["op", "path"],
                    },
                },
                "why": {"type": "string", "description": "What the change is for, in a few words."},
            },
            "required": ["edits"],
        },
    ),
]



def kit(changes: bool, formats: Iterable[str] | None = None) -> Kit:
    """The document's tools, and what the tutor is told about them: with
    `edit_document`, or without; told how to read `formats` (the kinds of
    the documents on screen), or every format with None."""
    told = system(formats)
    if changes:
        return Kit(system=f"{told}\n\n{CHANGES_SYSTEM}", tools=tuple(TOOLS))
    return Kit(system=told, tools=tuple(tool for tool in TOOLS if tool.name not in CHANGE_TOOLS))


MOST_TEXT = 60_000
"""How much of the document's JSON text `read_document` answers with."""

MOST_WORDS = 20_000
"""How much of the document's description `read_document` answers with."""


def describe_document(path: str, format: str, text: str, description: str) -> str:
    """What `read_document` answers with: the document in words and as its
    JSON text, as the question carried it. Named by its whole path, as the
    question lists it: two documents on screen may share a name."""
    body = text if len(text) <= MOST_TEXT else text[:MOST_TEXT] + "\n…(cut)"
    editor_view = description.strip()
    return (
        f"`{path or 'the document'}` ({format}) as it was when they asked.\n"
        + (f"As their editor showed it:\n```\n{editor_view[:MOST_WORDS]}\n```\n" if editor_view else "")
        + f"The file's JSON text:\n```json\n{body}\n```"
    )


def brief(format: str, text: str, description: str) -> str:
    """What the question says of a document: its format and size, and the
    first lines of its description, which say what it holds ("Deck: Cell
    biology; 3 cards; in boxes 1-5: 1, 0, 1, 1, 0")."""
    heading = [line.strip() for line in description.splitlines() if line.strip()][:2]
    summary = "; ".join(line if len(line) <= 160 else line[:159] + "…" for line in heading)
    return f"a structured document ({format}), {len(text):,} characters of JSON" + (f" -- {summary}" if summary else "")
