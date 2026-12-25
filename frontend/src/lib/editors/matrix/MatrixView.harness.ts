/**
 * What `MatrixView.svelte`'s test snippets are handed, as `h`. Imported by
 * the component as a type only, so it never reaches a build.
 */
import * as Y from "yjs";
import { layout } from "../../json/document";
import type { Json } from "../../json/parse";
import { documents } from "../../documents/registry.svelte";
import type { Transformation } from "./format";

export const SHEAR: Transformation = {
  title: "A shear",
  notes: "",
  matrix: [
    [1, 1],
    [0, 1],
  ],
  vectors: [{ id: "v", label: "v", x: 1, y: 2, by: "" }],
};

/** A transformation's text, laid out as a new file is, in a room of its own. */
export const textOf = (value: Transformation) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, `${layout(value as unknown as Json)}\n`);
  return text;
};

export const emptyText = () => new Y.Doc().getText("content");

/** The file, as JSON. */
export const fileOf = (text: Y.Text) => JSON.parse(text.toString()) as Transformation;

const region = (root: HTMLElement, name: string) => root.querySelector<HTMLElement>(`[data-region="${name}"]`);

export const det = (root: HTMLElement) => region(root, "matrix-det")?.textContent?.trim();
export const kindOf = (root: HTMLElement) => root.querySelector(".kind")?.textContent?.trim();
export const numpyOf = (root: HTMLElement) => region(root, "matrix-numpy")?.textContent ?? "";
export const entries = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLInputElement>('[data-region="matrix-entries"] input')].map((input) => input.value);
export const vectorIds = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>('[data-region="vector-row"]')].map((row) => row.dataset.id);

/** Type into the `n`th entry, row by row, and let go of it (the change event). */
export const typeEntry = (root: HTMLElement, n: number, value: string) => {
  const input = root.querySelectorAll<HTMLInputElement>('[data-region="matrix-entries"] input')[n];
  input.value = value;
  input.dispatchEvent(new Event("change", { bubbles: true }));
};

/** The text of the document the tutor finds at `path`, or `undefined` when it finds none. */
export const tutorReads = (path: string) => documents.find(path)?.text();
