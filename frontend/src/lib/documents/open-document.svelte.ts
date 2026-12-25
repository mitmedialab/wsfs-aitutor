/**
 * A document open in its editor: what every editor of a format's JSON does
 * the same way, whatever it draws. Its text read and written through a
 * `JsonDocument`, its text boxes kept in step (`text-fields.ts`), the tutor
 * told of it (`registry.svelte.ts`), an empty file begun, and all of it let
 * go when the view does.
 *
 * Call it while the component is set up, and put `root` on the outermost
 * element:
 *
 *   const props: EditorProps = $props();
 *   const view = new OpenDocument(() => props, DECK, { name: "cards", describe });
 *   ...
 *   <div use:view.root> <input use:view.fields.edit={["title"]} /> {view.value.cards.length}
 */
import { onDestroy, onMount, untrack } from "svelte";
import { JsonDocument, type Format } from "../json/document";
import { holdFocus } from "./focus";
import { documents, pictureOf, readThenEdit, type DocumentHandle } from "./registry.svelte";
import { TextFields, fit, fitOnResize } from "./text-fields";
import type { EditorProps } from "./views";

/** What differs from one format's editor to the next. */
export type Options<T> = {
  /** The format's name, as the tutor's tools know it. */
  name: string;
  /** The document in words, for the tutor. */
  describe: (value: T) => string;
  /** What the tutor's picture is of, when not the whole view. */
  picture?: () => HTMLElement | undefined;
  /** Text areas are as tall as their text. */
  fits?: boolean;
};

export class OpenDocument<T> {
  readonly doc: JsonDocument<T>;
  readonly fields: TextFields<T>;
  readonly readonly: boolean;
  /** The document as it last read cleanly: what the view draws. */
  value = $state.raw() as T;
  /** Where the text does not read, now. The view goes on showing `value`, so this says why it does not change. */
  problems = $state.raw<JsonDocument<T>["problems"]>([]);
  /** The text is JSON, but of something else: a list, a number. */
  isSomethingElse = $state(false);
  canUndoTutor = $state(false);

  /** The file the tutor knows this as; `undefined` for a preview, which it is not told of. */
  readonly #entry: string | undefined;
  readonly #fits: boolean;
  #root: HTMLElement | undefined;

  constructor(props: () => EditorProps, format: Format<T>, { name, describe, picture, fits = false }: Options<T>) {
    // Once: the panel mounts a new view for a new room (`{#key}`), and under one only `path` can change (`documents.rename`).
    const { entry, path, text, readonly = false, preview = false } = untrack(props);
    this.#entry = preview ? undefined : entry;
    this.#fits = fits;
    this.readonly = readonly;
    this.doc = new JsonDocument(text, format, {
      readonly,
      onWrite: () => props().onWrite?.(),
      schedule: (callback) => requestAnimationFrame(callback),
    });
    this.fields = new TextFields(this.doc, fits ? fit : undefined);
    this.refresh();
    const handle: DocumentHandle = readThenEdit({
      entry,
      path,
      format: name,
      text: () => text.toString(),
      describe: () => describe(this.doc.value),
      picture: () => pictureOf(picture ? picture() : this.#root),
      edit: (edits, lastRead) => this.doc.edit(edits, "tutor", lastRead),
    });
    // Both: problems come and go with no change in what the document says, which is all `doc` tells of.
    const stops = [this.doc.subscribe(this.refresh), this.doc.structuredEditor.subscribe(this.refresh)];
    onMount(() => {
      if (!readonly && text.toString().trim() === "") this.doc.begin();
      if (!preview) documents.register(handle);
    });
    onDestroy(() => {
      if (!preview) documents.unregister(entry, handle);
      for (const stop of stops) stop();
      this.fields.destroy();
      this.doc.destroy();
    });
  }

  /** Show what the document says now, without waiting for the next frame. */
  readonly refresh = () => {
    const { root } = this.doc.projection;
    this.value = this.doc.value;
    this.problems = this.doc.problems;
    this.isSomethingElse = root !== undefined && root.kind !== "object";
    this.canUndoTutor = this.doc.canUndoTutor;
  };

  /** Note this document as the one in front, for the tutor. `root` does it for a touch; call it for one the page never hears of. */
  readonly markActive = () => this.#entry !== undefined && documents.markActive(this.#entry);

  /**
   * The Svelte action for the view's outermost element: focus kept when
   * somebody moves what is typed in, and the document noted as the one in
   * front, for the tutor, when it is touched.
   */
  readonly root = (node: HTMLElement) => {
    this.#root = node;
    node.addEventListener("pointerdown", this.markActive);
    node.addEventListener("focusin", this.markActive);
    const releaseFocus = holdFocus(node);
    const stopFitting = this.#fits ? fitOnResize(node) : undefined;
    return {
      destroy: () => {
        node.removeEventListener("pointerdown", this.markActive);
        node.removeEventListener("focusin", this.markActive);
        releaseFocus();
        stopFitting?.();
      },
    };
  };
}
