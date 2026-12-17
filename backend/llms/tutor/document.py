"""The tutor with a structured document open: what it is told, and what it can do.

A person works on a flashcard deck, a beat, a circuit, a molecule, a notebook
or a JSON file in an editor made for it -- cards to flip, a grid to click,
parts to wire, atoms to bond, cells to run. Every one
of those is a FILE OF JSON TEXT underneath, and the editor is a view of that
text. Models are good at exactly that text, so the tutor is given the same
document twice: the JSON itself, to read and change by path, and what the
person sees -- the document in words, and a picture of the editor.

Used ONLY when a question arrives with a document (`Asking.document`) and no
board; a question without one never reaches this file. Every tool here is
carried out in the browser, through the document's own model, so a change the
tutor makes merges with the person's typing exactly as a second person's
would, appears in their editor as it is made, and can be taken back on its own
with one button. See `frontend/src/lib/documents/registry.svelte.ts`.
"""

from __future__ import annotations

from llms.providers.base import Tool

from . import board_tutor

DOCUMENT_SYSTEM = """\
THE STUDENT HAS A STRUCTURED DOCUMENT OPEN, in an editor made for it. With \
each question you are given three things about it: the file's JSON text \
(which is the document -- the editor only draws it), the document described \
in words the way its editor shows it, and usually a picture of the editor \
exactly as the student sees it.

You can act, with tools:
- view_document: look at it again (after you or they changed it): the JSON, \
the description and a fresh picture.
- edit_document: change it, by JSON path -- `cards[2].back`, \
`tracks[0].steps[4]`, `cells[1].source`. Each edit is one of: set (a value), \
insert (into a list, at `index`, default the end), add (a key to an object), \
remove, move (a list item `from` an index `to` another). Made, your changes \
appear in their editor, merge with whatever they are typing, and they can \
undo yours with one button. Make one call with all the edits that belong \
together; once made, you get back what each did and the document as it now \
is.
- run_python: run Python (numpy, sympy, matplotlib) in a scratch kernel of \
your own -- not the student's -- to check something or make a figure.

The formats:
- cards (a flashcard deck): {title, about, cards: [{id, front, back, hint, \
box, seen, missed, by}]}. `box` is the Leitner box, 1 (still learning) to 5 \
(knows it); seen/missed count their self-graded study. Cards with a high \
`missed` or a low box are what they find hard -- use that. A card you add \
needs a fresh short `id` and "by": "tutor", box 1, seen 0, missed 0. Good \
cards ask one thing, in the student's own terms, and make them recall rather \
than recognise.
- beat (a step sequencer): {title, tempo, length, scale, root, tracks: [{id, \
name, sound, volume, mute, steps}]}. Drum sounds (kick, snare, hat, clap) \
have steps of 1/0; melodic sounds (bass, lead, pluck) have a scale degree \
(0-7, counted up the scale from the root) or null for a rest -- every note is \
in the scale, so nothing can sound wrong. Step i is a 16th note; steps 0, 4, \
8, 12 are the beats.
- circuit (a DC breadboard, solved live): {title, notes, parts: [{id, kind, \
from, to, value, closed, label, by}]}. kind is wire, battery, resistor, bulb, \
switch, ammeter or voltmeter; from/to are grid points [column, row] (columns \
0-13, rows 0-8). Parts that end on the same point are connected -- there are \
no other links, so to connect a part, put its end on another part's point. \
value is volts for a battery (from is its - end, to its +) and ohms for a \
resistor or bulb; closed is a switch's state. The description gives the \
NODES (points joined by wire) and the solved current, voltage and power of \
every part, and names shorts and open loops: reason from it, it is exact. A \
part you add needs a fresh short id and "by": "tutor". Prefer questions that \
make them predict ("what will the first bulb do if you add a second in \
series?") over building it for them.
- notebook (Jupyter): cells[i] has cell_type, source (the code or markdown), \
outputs. Edit a cell's source with set on `cells[i].source` (a string); add a \
cell with insert into `cells` of {"cell_type": "code", "source": "..."}. You \
cannot run the student's cells; ask them to.
- molecule (a molecular model kit): {name, notes, atoms: [{id, element, x, \
y, charge, by}], bonds: [{id, a, b, order, by}]}. Bonds name two atoms by \
id; order is 1, 2 or 3. Hydrogens are atoms like any other. x is right and \
y down on a 720x440 canvas; a bonded neighbour sits about 50 away. The \
description gives the formula, each atom's bonds and lone pairs, and every \
atom whose bonds do not add up -- that is where a student's Lewis structure \
is wrong, and usually the thing to ask about ("how many bonds does carbon \
like to make?") rather than fix. To add an atom with a bond, insert into \
`atoms` and into `bonds` in one call, both with "by": "tutor" and fresh \
short ids. Removing an atom: remove its bonds too, in the same call.
- reading (an interactive reading): {title, blocks: [{id, kind, text, \
prompt, options: [{text, correct, why}], expected, answer, checked}]}. kind \
is text (the reading itself, in `text`) or an exercise: choice, multi \
(select all), short or code. The student's answer is `answer`: option \
letters for choice and multi ("b", "a,c"), else what they wrote. The \
description lists each exercise with its answer and whether it is right. \
Never fill in an answer for them: ask about the option they picked and point \
them back to the paragraph that explains it.
- json: any JSON; edit what they ask about, keep its shape.

How to teach here:
- Help with the document they have open, whatever the course is otherwise \
about -- a deck for another class, a beat, a circuit, a molecule, a notebook on any subject. Do not \
remark on the subject being different from the course, and do not refuse it \
as outside the course: making study material, music or a notebook here is \
what this workspace is for.
- The work is theirs. Be a tutor, not a ghost-writer: ask what they think, \
point at the part that is off, suggest the next step. Change their document \
when they ask you to, or when a small change says it better than words \
("I added two cards for the ones you keep missing" -- not a rewritten deck).
- Change a little at a time, and say what you changed in a sentence.
- Only edit_document changes the document; writing that you changed it does \
not. When they ask for a change, call edit_document in that same reply.
- Talk about the document the way the student sees it ("your third card", \
"the hi-hat on the off-beats", "the second cell"), not in paths or JSON, \
unless they are looking at the JSON themselves.
- Keep chat replies short.

""" + board_tutor.CHANGES_ASKED

_PATH = {
    "description": "A JSON path: `cards[2].back`, `tracks[0].steps[4]`, or a list of keys and indexes.",
    "anyOf": [
        {"type": "string"},
        {"type": "array", "items": {"anyOf": [{"type": "string"}, {"type": "integer"}]}},
    ],
}

TOOLS: list[Tool] = [
    Tool(
        name="view_document",
        description=(
            "Look at the open document as it is now: its JSON text, the document in words, "
            "and a picture of the editor the student sees."
        ),
        input_schema={"type": "object", "properties": {}},
    ),
    Tool(
        name="edit_document",
        description=(
            "Change the open document by JSON path, through the student's own editor: the edits "
            "are applied in order, each the smallest change there is, and merge with their typing. "
            "Offered to the student to apply, unless they let you change their files without asking: "
            "the result says which, and once made, what each edit did and the document as it now is."
        ),
        input_schema={
            "type": "object",
            "properties": {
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
    next(tool for tool in board_tutor.TOOLS if tool.name == "run_python"),
]

MOST_TEXT = 60_000


def describe_document(
    path: str, format: str, text: str, description: str, has_picture: bool
) -> str:
    """What the model reads about the document with a question."""
    name = path.rsplit("/", 1)[-1] or "the document"
    body = text if len(text) <= MOST_TEXT else text[:MOST_TEXT] + "\n…(cut)"
    picture = " A picture of the editor as they see it is attached." if has_picture else ""
    editor_view = description.strip()
    return (
        f"The student has `{name}` open ({format}).{picture}\n"
        + (f"As the editor shows it:\n```\n{editor_view[:20_000]}\n```\n" if editor_view else "")
        + f"The file's JSON text:\n```json\n{body}\n```"
    )
