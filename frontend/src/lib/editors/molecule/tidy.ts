/**
 * Bonds that point at nothing, and second bonds between one pair of atoms,
 * taken out of a molecule's file.
 *
 * WHERE THEY COME FROM. A bond names two atoms by id, in another list, and
 * the text's merge knows nothing of that: one student removes an atom (and,
 * in the same edit, every bond to it they can see) while another draws a new
 * bond to it -- both edits merge cleanly, and the new bond points at an atom
 * that is gone. Two students drawing the same bond leave two. `read` already
 * ignores both, so nobody SEES them; this takes them out of the file too, so
 * the file says what the screen does and a later reader (a person in the
 * text, the tutor, another program) is not misled.
 *
 * THE RULES, which are settling's (`lib/json/settle.ts`):
 *
 *   - ONLY DELETIONS, each compiled against the text as it is, the same way
 *     on every client: clients that tidy the same text at once delete the
 *     same characters, and Yjs merges the same deletion made twice into one.
 *   - NOT WHILE ANYBODY IS AT IT. Only once the text has been left alone
 *     (`after`, and a moment more of this client's own, so that clients do
 *     not all tidy at once), only when it reads cleanly, and standing down if
 *     it changed meanwhile. A person typing a bond into the text by hand
 *     passes through ids that are not atoms yet -- `"a"` on the way to
 *     `"a12"` -- and is never tidied away mid-word.
 *   - A BOND TO NOTHING GOES ONLY IF ITS ATOM WAS SEEN HERE AND IS GONE: the
 *     debris of a removal, which is what removing-beats-changing says goes.
 *     A bond to an id this client never saw as an atom is somebody's
 *     unfinished typing, or a mistake for a person to see, and is left.
 *   - Of two bonds between one pair, the one later in the list goes -- the
 *     same one on every client.
 *
 * A TIDY IS NOBODY'S TO UNDO. Its writes carry its own `origin`, and every
 * undo history tracks only its own writes -- the structured editor's, the
 * tutor's, and the text editor's (`lib/editors/code/undo.ts`) -- so nobody's later
 * Ctrl+Z puts back a bond it took out.
 */
import type * as Y from "yjs";

import { compile, targetOf } from "../../json/compile";
import type { JsonDocument } from "../../json/document";
import { nodeAt } from "../../json/document";
import { project, type Node } from "../../json/parse";
import { write } from "../../json/shared";
import { pairOf, type Molecule } from "./format";

const field = (item: Node, name: string) => {
  const value = item.children.find((child) => child.key?.name === name)?.value;
  return typeof value === "string" ? value : undefined;
};

/**
 * The bonds that should not be in `text`, in list order: to an atom that is
 * gone (and that `knownIds` says was an atom), or a second between one pair.
 * Nothing while the text does not read cleanly.
 */
export const untidy = (text: string, knownIds: ReadonlySet<string>): Node[] => {
  const projection = project(text, "json");
  if (projection.root === undefined || projection.problems.length > 0) return [];
  const atoms = nodeAt(projection, ["atoms"]);
  const bonds = nodeAt(projection, ["bonds"]);
  if (atoms?.kind !== "array" || bonds?.kind !== "array") return [];
  const present = new Set(atoms.children.filter((atom) => atom.kind === "object").map((atom) => field(atom, "id")));
  const pairs = new Set<string>();
  const out: Node[] = [];
  for (const bond of bonds.children) {
    if (bond.kind !== "object" || !bond.intact) continue;
    const [a, b] = [field(bond, "a"), field(bond, "b")];
    if (a === undefined || b === undefined || a === b) continue;
    const missing = [a, b].filter((id) => !present.has(id));
    if (missing.length > 0) {
      if (missing.every((id) => knownIds.has(id))) out.push(bond);
      continue;
    }
    const pair = pairOf(a, b);
    if (pairs.has(pair)) out.push(bond);
    else pairs.add(pair);
  }
  return out;
};

/** Counted in a file, for checks: bonds to nothing, and pairs bonded twice -- whether or not anybody saw the atoms. */
export const untidyCount = (text: string) => {
  try {
    const value = JSON.parse(text) as { atoms?: { id?: unknown }[]; bonds?: { a?: unknown; b?: unknown }[] };
    const ids = new Set((value.atoms ?? []).map((atom) => atom?.id));
    const pairs = new Set<string>();
    let bad = 0;
    for (const bond of value.bonds ?? []) {
      if (!ids.has(bond?.a) || !ids.has(bond?.b)) bad++;
      else if (pairs.has(pairOf(String(bond.a), String(bond.b)))) bad++;
      else pairs.add(pairOf(String(bond.a), String(bond.b)));
    }
    return bad;
  } catch {
    return 0;
  }
};

/** How a {@link Tidier} waits, and whom it tells. */
export type TidyOptions = {
  /** How long the text must be left alone first, in ms; this client waits up to as long again. Default 2000. False: only when `tidy()` is called. */
  after?: number | false;
  /** Called after it writes, so the file gets stored. */
  onWrite?: () => void;
};

/** Tidies one molecule document's text, for as long as it is open. */
export class Tidier {
  readonly #doc: JsonDocument<Molecule>;
  readonly #text: Y.Text;
  readonly #options: TidyOptions;
  /** Atom ids this client has seen in the molecule: a bond to one of these that is gone is a removal's debris. */
  readonly knownIds = new Set<string>();
  /** Its own writes: nobody's to undo. */
  readonly origin = { tidier: true };
  #quiet: ReturnType<typeof setTimeout> | undefined;
  #unsubscribe: () => void;
  #observer = () => this.#schedule();

  constructor(doc: JsonDocument<Molecule>, options: TidyOptions = {}) {
    this.#doc = doc;
    this.#text = doc.text;
    this.#options = options;
    this.look();
    this.#unsubscribe = doc.subscribe(() => this.look());
    this.#text.observe(this.#observer);
  }

  /** Note the atoms the document reads as having now. */
  look() {
    for (const atom of this.#doc.value.atoms) this.knownIds.add(atom.id);
  }

  #schedule() {
    const after = this.#options.after ?? 2000;
    if (after === false || this.#doc.options.readonly) return;
    clearTimeout(this.#quiet);
    const textBefore = this.#text.toString();
    this.#quiet = setTimeout(() => {
      if (this.#text.toString() === textBefore) this.tidy();
    }, after + Math.random() * after);
  }

  /** Take out what should not be there, now. True if it wrote. */
  tidy(): boolean {
    if (this.#doc.options.readonly) return false;
    this.look();
    let hasWritten = false;
    // One at a time, each compiled against the text as the last left it: the same steps on every client from the same text.
    for (let guard = 0; guard < 200; guard++) {
      const text = this.#text.toString();
      const [first] = untidy(text, this.knownIds);
      if (!first) break;
      const compilation = compile(text, { op: "remove", target: targetOf(first) }, "json");
      if (!compilation.ok || compilation.edits.some((edit) => edit.content !== "")) break;
      write(this.#text, compilation.edits, this.origin);
      hasWritten = true;
    }
    if (hasWritten) this.#options.onWrite?.();
    return hasWritten;
  }

  /** Stop watching the text. */
  destroy() {
    clearTimeout(this.#quiet);
    this.#unsubscribe();
    this.#text.unobserve(this.#observer);
  }
}
