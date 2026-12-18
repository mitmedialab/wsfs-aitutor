/** What `tutor.ts`'s tests call. Imported by `tutor.ts` as a type only. */
import * as Y from "yjs";

import { NotebookText } from "./model";
import { START } from "./model.harness";
import { notebookHandle } from "./tutor";

/** The tutor's notebook in one browser, a person typing in the other. */
const two = () => {
  const docs = [new Y.Doc(), new Y.Doc()];
  docs[0].getText("t").insert(0, START);
  Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]));
  const books = docs.map((doc) => new NotebookText(doc.getText("t"), { schedule: (callback) => callback() }));
  const handle = notebookHandle(books[0], { entry: "e", path: "work/plot.ipynb", text: docs[0].getText("t"), picture: async () => undefined });
  const hear = () => {
    for (let round = 0; round < 4; round++) {
      Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0], Y.encodeStateVector(docs[1])));
      Y.applyUpdate(docs[0], Y.encodeStateAsUpdate(docs[1], Y.encodeStateVector(docs[0])));
      for (const book of books) book.flush();
    }
  };
  return { docs, books, handle, hear, destroy: () => (handle.destroy(), books.forEach((book) => book.destroy())) };
};

const valid = (text: string) => {
  try {
    const value = JSON.parse(text);
    return Array.isArray(value.cells) && value.nbformat === 4;
  } catch {
    return false;
  }
};

/** The tutor fixes a cell's code while the person types at its end: both kept, as Jupyter's lines. */
export const fixWhileTyping = () => {
  const { docs, books, handle, hear, destroy } = two();
  const person = books[1];
  person.setSource("load", `${person.cells[1].source}\nprint(x)`);
  const outcome = handle.edit([{ op: "set", path: "cells[1].source", value: "import math\nx = 2\nprint('loaded')" }]);
  hear();
  const result = {
    outcome,
    source: person.cells[1].source,
    same: docs[0].getText("t").toString() === docs[1].getText("t").toString(),
    valid: valid(docs[1].getText("t").toString()),
  };
  destroy();
  return result;
};

/** A batch: a markdown cell added, a cell moved to the top, one removed, a kind changed, and its metadata set by path. */
export const reshape = () => {
  const { docs, books, handle, hear, destroy } = two();
  const outcome = handle.edit([
    { op: "insert", path: "cells", index: 1, value: { cell_type: "markdown", source: "## Loading" } },
    { op: "move", path: "cells", from: 3, to: 0 },
    { op: "remove", path: "cells[1]" },
    { op: "set", path: "cells[0].cell_type", value: "markdown" },
    { op: "set", path: "cells[1].metadata", value: { tags: ["setup"] } },
  ]);
  hear();
  const file = JSON.parse(docs[1].getText("t").toString());
  const result = {
    ok: outcome.ok,
    kinds: books[1].cells.map((cell) => cell.kind),
    sources: books[1].cells.map((cell) => cell.source.split("\n")[0]),
    tags: file.cells[1].metadata.tags,
    valid: valid(docs[1].getText("t").toString()),
  };
  destroy();
  return result;
};

/** What the tutor reads about a notebook: each cell, its kind and source, and what it printed. */
export const readDescription = () => {
  const { handle, destroy } = two();
  const description = handle.describe();
  destroy();
  return description;
};

/**
 * The tutor reads the notebook; then the person adds a cell at the top and
 * types into the cell the tutor read as `cells[1]`; then the tutor's edit of
 * `cells[1].source` arrives. It lands on the cell it read, by id -- not on
 * whatever is second now -- and the person's typing in it is kept.
 */
export const editsWhatItRead = () => {
  const { docs, books, handle, hear, destroy } = two();
  const snapshot = docs[0].getText("t").toString();
  const person = books[1];
  const id = person.cells[1].id;
  person.addCell(undefined, "markdown", "# Top");
  person.setSource(id, `${person.cells.find((cell) => cell.id === id)!.source}\nprint(x)`);
  hear();
  const outcome = handle.edit([{ op: "set", path: "cells[1].source", value: "import math\nx = 2\nprint('loaded')" }], snapshot);
  hear();
  const result = {
    outcome,
    sources: person.cells.map((cell) => cell.source),
    same: docs[0].getText("t").toString() === docs[1].getText("t").toString(),
  };
  destroy();
  return result;
};
