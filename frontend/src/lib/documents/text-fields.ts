/**
 * The text boxes of a document's editor -- a deck's cards, a track's name, a
 * circuit's notes -- each kept in step with one string of the file.
 *
 * A keystroke is written as the DIFFERENCE between what its box showed and
 * what it shows now, so two people typing in one box both keep what they
 * typed. That holds only while a box shows what the file says, which is what
 * this module is for:
 *
 *   - Somebody else's typing goes into the boxes AT ONCE, not on the next
 *     frame: a keystroke landing in between would write their change away.
 *   - A box follows its own string even while something ELSE in the file is
 *     broken and the document as a whole shows how it last was.
 *   - What each box showed before its latest keystroke is remembered, and
 *     the keystroke is made on what the file says now (`JsonDocument.type`'s
 *     `base`): a box that was behind deletes nothing it had not shown.
 *   - A string that is not there for a moment (an item being moved is out of
 *     the text between its old copy going and its new one arriving) leaves
 *     its box as it is, caret and all.
 */
import type { JsonDocument } from "../json/document";
import { characterEdit } from "../json/compile";
import { idAt } from "../json/paths";
import type { Node, Projection } from "../json/parse";

export type TextBox = HTMLInputElement | HTMLTextAreaElement;

/**
 * Which string of the file a box shows: one of the document's own
 * (`["title"]`), or one of an item of a keyed list, the item named by its id
 * so that moving it keeps its box (`["cards", "k3f9a2", "front"]`).
 */
export type Field = readonly [name: string] | readonly [list: string, id: string, name: string];

/**
 * Put `value` in a box, keeping the caret where it was in the text around it,
 * and a selection on what was selected: typing over it takes out nothing that
 * somebody typed at its edges, as in the code editor (`places.ts`).
 */
export const showText = (box: TextBox, value: string) => {
  if (box.value === value) return;
  const change = characterEdit(0, box.value, value);
  const mapOffset = (at: number) =>
    at <= change.offset
      ? at
      : at >= change.offset + change.length
        ? at + change.content.length - change.length
        : change.offset + change.content.length;
  const focused = document.activeElement === box;
  const [start, stop] = [box.selectionStart ?? 0, box.selectionEnd ?? 0];
  box.value = value;
  if (!focused) return;
  const isTypedAtStart = start < stop && change.length === 0 && change.offset === start;
  box.setSelectionRange(isTypedAtStart ? start + change.content.length : mapOffset(start), mapOffset(stop));
};

/** A text area as tall as its text. Hidden -- in a background tab -- it measures nothing: `fitOnResize` fits it when it shows. */
export const fit = (box: TextBox) => {
  if (!(box instanceof HTMLTextAreaElement) || box.offsetParent === null) return;
  box.style.height = "auto";
  box.style.height = `${box.scrollHeight + 2}px`;
};

/** Every text area under `root` fitted again when `root` changes size, as it does when its tab is shown. Returns the way to stop. */
export const fitOnResize = (root: HTMLElement) => {
  const observer = new ResizeObserver(() => root.querySelectorAll("textarea").forEach(fit));
  observer.observe(root);
  return () => observer.disconnect();
};

/** A key's value in an object: for a key there twice, the one `JSON.parse` keeps. */
const childOf = (parent: Node | undefined, name: string) =>
  parent?.children.find((child) => child.key?.name === name && child.duplicate !== "shadowed");

/** Finds fields in one reading of the text, looking through each list for its items only once. */
const finder = (projection: Projection | undefined) => {
  const lists = new Map<string, Map<string, Node>>();
  const itemOf = (list: string, id: string) => {
    let items = lists.get(list);
    if (items === undefined) {
      items = new Map();
      const node = childOf(projection?.root, list);
      for (const [index, item] of (node?.children ?? []).entries()) {
        const itemId = idAt(node, index);
        // The first copy of an item that is there twice, as every format reads it.
        if (itemId !== undefined && !items.has(itemId)) items.set(itemId, item);
      }
      lists.set(list, items);
    }
    return items.get(id);
  };
  return (field: Field): { parent: Node | undefined; name: string; node: Node | undefined } => {
    const [parent, name] = field.length === 1 ? [projection?.root, field[0]] : [itemOf(field[0], field[1]), field[2]];
    return { parent, name, node: childOf(parent, name) };
  };
};

const textIn = (node: Node | undefined) =>
  node?.kind === "string" && node.intact && typeof node.value === "string" ? node.value : undefined;

/** What a field says in the text this moment; `undefined` when it is not there, or is broken. */
export const textAt = <T>(doc: JsonDocument<T>, field: Field): string | undefined => textIn(finder(doc.projection)(field).node);

/** A document's text boxes: `edit` on each (`use:fields.edit={["title"]}`), and `destroy` when the view goes. */
export class TextFields<T> {
  readonly #doc: JsonDocument<T>;
  readonly #onShow: (box: TextBox) => void;
  readonly #boxes = new Map<string, { box: TextBox; field: Field }>();
  readonly #shown = new WeakMap<TextBox, string>();

  /** `onShow` is called whenever what a box holds has changed: `fit`, for a view whose text areas grow. */
  constructor(doc: JsonDocument<T>, onShow: (box: TextBox) => void = () => {}) {
    this.#doc = doc;
    this.#onShow = onShow;
    doc.text.observe(this.#follow);
  }

  /** The Svelte action that makes a box show, and write, one field. */
  readonly edit = (box: TextBox, initial: Field) => {
    let field = initial;
    let key = "";
    const release = () => {
      if (this.#boxes.get(key)?.box === box) this.#boxes.delete(key);
    };
    const hold = (next: Field) => {
      release();
      field = next;
      key = next.join(":");
      // What `holdFocus` finds the box again by, when moving its item takes the box out of the page and puts it back.
      box.dataset.focusKey = key;
      this.#boxes.set(key, { box, field });
      this.#show(box, this.#read(field));
    };
    const write = () => this.#write(box, field);
    hold(initial);
    requestAnimationFrame(() => this.#onShow(box));
    box.addEventListener("input", write);
    return {
      update: (next: Field) => {
        if (next.join(":") !== key) hold(next);
      },
      destroy: () => {
        box.removeEventListener("input", write);
        release();
      },
    };
  };

  /** Put the keyboard in a field's box, if it has one. */
  focus(field: Field) {
    this.#boxes.get(field.join(":"))?.box.focus();
  }

  destroy() {
    this.#doc.text.unobserve(this.#follow);
  }

  readonly #follow = () => {
    if (this.#boxes.size === 0) return;
    const find = finder(this.#doc.projection);
    for (const { box, field } of this.#boxes.values()) {
      const value = textIn(find(field).node);
      if (value !== undefined) this.#show(box, value);
    }
  };

  /** What a box starts with: its string, or while that does not read, what it last was. */
  #read(field: Field) {
    return textAt(this.#doc, field) ?? textIn(finder(this.#doc.structuredEditor.state.lastGood)(field).node) ?? "";
  }

  #show(box: TextBox, value: string) {
    this.#shown.set(box, value);
    if (box.value === value) return;
    showText(box, value);
    this.#onShow(box);
  }

  #write(box: TextBox, field: Field) {
    const { parent, name, node } = finder(this.#doc.projection)(field);
    const doc = this.#doc;
    let ok = false;
    // While the text is broken two things can have one path: only one that leads back to this string.
    if (node) ok = doc.node(node.path)?.offset === node.offset && doc.type(node.path, box.value, this.#shown.get(box)).ok;
    // A file written by hand, or by the tutor, may leave out a string that is empty.
    else if (parent?.kind === "object" && parent.intact)
      ok = doc.edit([{ op: "add", path: parent.path, key: name, value: box.value }]).ok;
    // What the box shows is what the next keystroke is made on. Refused -- read-only, or gone -- it goes back to what it showed.
    if (ok) this.#shown.set(box, box.value);
    else this.#show(box, textIn(node) ?? this.#shown.get(box) ?? "");
    this.#onShow(box);
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { afterMove, typeInto, typeOver, typeTogether } from "./text-fields.harness";

declare namespace TextFields {
  /** What a keystroke in a box does to the file, whatever state the file is in. */
  export type Typing = Table<
    typeof typeInto,
    [
      [args: ["clean", ["title"], "Cells!"], expected: { box: "Cells!"; file: "Cells!" }],
      [args: ["clean", ["cards", "b", "front"], "Holds the DNA?"], expected: { box: "Holds the DNA?"; file: "Holds the DNA?" }],
      /** something else in the file is broken: this string still reads, and is typed into */
      [args: ["broken elsewhere", ["cards", "b", "front"], "Holds the DNA?"], expected: { box: "Holds the DNA?"; file: "Holds the DNA?" }],
      /** a card with no hint, as the tutor or a person writing the file may leave it: typing one adds it */
      [args: ["clean", ["cards", "a", "hint"], "ATP"], expected: { box: "ATP"; file: "ATP" }],
      /** refused: the box goes back to what the file says */
      [args: ["read-only", ["title"], "Cells!"], expected: { box: "Cells"; file: "Cells" }],
      /** a title that is a number is not text to type into */
      [args: ["clean", ["count"], "8"], expected: { box: ""; file: null }],
    ]
  >;

  /** two people typing in one box: both keep theirs, the box shows both, and the caret stays by what it was by */
  export type Together = Table<
    typeof typeTogether,
    [
      [args: ["clean"], expected: { before: "Cells (unit 2)"; caret: 5; file: "My Cells (unit 2)"; box: "My Cells (unit 2)" }],
      [args: ["broken elsewhere"], expected: { before: "Cells (unit 2)"; caret: 5; file: "My Cells (unit 2)"; box: "My Cells (unit 2)" }],
    ]
  >;

  /** what somebody types at either edge of a selection is not in it, so typing over it leaves theirs */
  export type Over = Expect<Invoke<typeof typeOver, []>, "=", { selected: "Cells"; file: "My tiny notes! here" }>;

  /** a card moved while its box is typed into: the typing goes to that card, wherever it is, and out of the text for a moment the box is left alone */
  export type Moved = Expect<
    Invoke<typeof afterMove, []>,
    "=",
    { whileGone: "Holds DNA?"; fronts: ["b: Holds the DNA?", "a: What makes energy?"]; box: "Holds the DNA?" }
  >;
}
