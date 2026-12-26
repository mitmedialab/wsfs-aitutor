# notebook

`.ipynb` files open as notebooks: cells, edited where they stand.

| File | What it is |
|---|---|
| `model.ts` | `NotebookText`: the notebook as its own JSON text in the file's shared `Y.Text`, in Jupyter's format and layout -- read on every change, a cell's typing written as the keystrokes, everything else a field at a time, conflicts settled the same way on every client. Read its header. |
| `nbformat.ts` | Jupyter's format as `model.ts` reads and writes it: a `Cell`, what is text (`NOTEBOOK`), a source as Jupyter's lines and written back in the layout they have, a new notebook and a new cell. |
| `judge.ts` | `notebookJudge`: the rules settling deletes by -- the plain JSON rules, and what a list of cells can take that a hand-written list cannot. |
| `repairs.ts` | What is written when deleting is not enough: commas put back, missing fields filled in. |
| `damage.ts` | What text that does not parse still says: where the cells are by layout, a damaged cell's lines, the cells a broken list still holds. |
| `outputs.ts` | What a run leaves in the file: pictures, and text past 16 KB, go to the workspace's blob store and the output keeps a reference (`inline` puts them back, exactly). Read its header. |
| `NotebookView.svelte` | The cells, each a text area kept in step with the file at once; outputs; Run (Shift+Enter). |

The design is a whiteboard's (`lib/editors/whiteboard/text-records.ts`): the text is
the truth, the notebook is a view of it, and its text can be shown beside it
(the `{}` button) and edited there. The rules for what happens when people
change one thing at once are `lib/json/settle.ts`'s: a cell's `source` is
text and merges character by character; anything else, one side wins; and
removing beats changing. A notebook holds one kernel from the workspace's
pool while it is open, so its cells share their variables.

Its own repairs, on top of the shared rules, are for the list of cells,
which nobody writes by hand: commas between cells put back to one, a cell
moved twice at once kept once, a cell moved while somebody else's run
writes into it kept without what the run left stranded in it, and lines whose
quotes or comma went with somebody's deletion written as lines again. Each reads
only the text. A cell that is still broken then is shown as it last read, until
somebody mends it in the text. It is never written again from what one browser
remembers. An empty cell, new or cleared, has an empty line in it, `""`, where
Jupyter writes none: what two people type there at once then has quotes around it
from the first key (`linesOf` and `linesAfter` in `nbformat.ts`).

**Outputs.** A run's outputs are written whole when it finishes, and marked
with the kernel that made them (`metadata.wsfs.ran`). Every browser runs its
own kernel, so outputs in the shared file may come from somebody else's --
whose variables this one does not have; the view says so under them. The
bytes of a figure, and the rest of a long print, are not in the file at all:
like a board's pictures they are in the workspace's blob store by sha256,
under an `application/vnd.wsfs.asset+json` entry in the output's mime
bundle, beside a `text/plain` Jupyter shows instead. A file that leaves the
workspace should go through `inline` first.
