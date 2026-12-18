/**
 * The form's model, kept in the file's shared JSON text.
 *
 * suede.schemer's `Model` holds the form's data and is told every change a
 * field makes: `set`, `remove`, and the array buttons' `insert` and
 * `removeAt`. This one carries each change into the file instead, through
 * the JSON engine (`JsonDocument`, `lib/json/document.ts`): one field's
 * change is the smallest edit to the text, and a string is typed rather than
 * replaced, so two people editing the file at once (in the form or in its
 * text) merge as they do in every other editor here. Its `data` is a copy of
 * the document's value (`mirror`), never anything the text does not say.
 */
import { Model } from "../../../../suede.schemer";
import type { RenderNode } from "../../../../suede.schemer/types";
import type { JsonDocument } from "../../json/document";
import type { Json } from "../../json/parse";
import { segmentsOf } from "./pointers";

/** What a settings file holds: an object, or nothing yet. */
export type Settings = Record<string, unknown>;

/** A field, as the form names it. */
type Field = Pick<RenderNode, "path">;

const isObject = (value: unknown): value is Settings =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Whether a value can be written as JSON as it is: no `NaN`, no `undefined`. */
const isJson = (value: unknown): value is Json => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  return isObject(value) && Object.values(value).every(isJson);
};

/** The form's data for a document's value: a copy of it when it is an object, and empty otherwise. */
export const settingsIn = (value: Json | undefined): Settings => (isObject(value) ? structuredClone(value) : {});

/** `value` at the end of `steps` that don't exist yet: `["a", 0]` and 1 is `{ a: [1] }`. */
const nest = (steps: readonly (string | number)[], value: Json): Json =>
  steps.reduceRight<Json>((inner, step) => (typeof step === "number" ? [inner] : { [step]: inner }), value);

export class DocumentModel extends Model<"edit" | "view", Settings> {
  readonly #doc: JsonDocument<Json | undefined>;

  /** "view" draws the form without letting it change. */
  constructor(doc: JsonDocument<Json | undefined>, mode: "edit" | "view") {
    super(mode, settingsIn(doc.value));
    this.#doc = doc;
  }

  /** Read the document again: what anybody wrote, here or anywhere, is what the form shows. */
  mirror(): void {
    this.data = settingsIn(this.#doc.value);
  }

  /**
   * Whether the form may write now: in "edit" mode, and only into text that
   * reads cleanly (or is empty). A change aimed at a tree that is half
   * typed could land anywhere in it.
   */
  get #writable(): boolean {
    return this.editable && (this.#doc.text.toString().trim() === "" || this.#doc.projection.problems.length === 0);
  }

  /** `path` as segments of the text, a step into a list a number. */
  #segments(path: string) {
    return segmentsOf(path, (at) => this.#doc.node(at)?.kind);
  }

  override set(field: Field, value: unknown): void {
    if (this.#write(field.path, value)) super.set(field, value as never);
  }

  override remove(field: Field): void {
    if (!this.#writable) return;
    const at = this.#segments(field.path);
    if (this.#doc.node(at) !== undefined && this.#doc.remove(at).ok) super.remove(field);
  }

  override insert(field: Field, index: number, value: unknown): void {
    if (!this.#writable || !isJson(value)) return;
    const at = this.#segments(field.path);
    const list = this.#doc.node(at);
    // No list there yet (or a null where one goes): one with this item in it.
    if (list === undefined || list.kind === "null") return this.set(field, [value]);
    if (list.kind === "array" && this.#doc.insert(at, index, value).ok) super.insert(field, index, value);
  }

  override removeAt(field: Field, index: number): void {
    if (!this.#writable) return;
    const at = [...this.#segments(field.path), index];
    if (this.#doc.node(at) !== undefined && this.#doc.remove(at).ok) super.removeAt(field, index);
  }

  /**
   * One field's new value, written into the text: replaced where it is, or
   * added under the nearest part of its path that is there. An empty file
   * becomes `{}` first. True if it was written.
   */
  #write(path: string, value: unknown): boolean {
    if (!this.#writable || !isJson(value)) return false;
    const doc = this.#doc;
    if (doc.node([]) === undefined && !doc.begin()) return false;
    const at = this.#segments(path);
    let there = 0;
    while (there < at.length && doc.node(at.slice(0, there + 1)) !== undefined) there += 1;

    if (there === at.length) {
      const node = doc.node(at);
      // Typed, from what the field showed, so somebody else's typing in it is kept.
      if (typeof value === "string" && node?.kind === "string") {
        const shownValue = this.get({ path });
        return doc.type(at, value, typeof shownValue === "string" ? shownValue : undefined).ok;
      }
      return doc.set(at, value).ok;
    }

    const holder = at.slice(0, there);
    const step = at[there];
    const nestedValue = nest(at.slice(there + 1), value);
    const kind = doc.node(holder)?.kind;
    if (kind === "object") return doc.add(holder, String(step), nestedValue).ok;
    if (kind === "array" && typeof step === "number") return doc.insert(holder, step, nestedValue).ok;
    return false;
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  anEmptyFileBegins,
  changesThroughTheForm,
  mirrors,
  refusals,
  typingKeepsSomebodyElses,
} from "./model.harness.svelte";

declare namespace DocumentModel {
  /** set, remove and the array buttons each land in the text; what isn't there yet is added under what is */
  export type Changes = Expect<
    Invoke<typeof changesThroughTheForm, []>,
    "=",
    {
      title: "While loops";
      tags: ["practice"];
      tutor: { mode: "socratic" };
      limits: { per_day: 3 };
      files: ["intro.py"];
    }
  >;
  /** a keystroke is made on what the file says now, so somebody else's typing in the field stays */
  export type Merges = Expect<Invoke<typeof typingKeepsSomebodyElses, []>, "=", "While Loops!">;
  export type Begins = Expect<Invoke<typeof anEmptyFileBegins, []>, "=", { tutor: { mode: "off" } }>;
  /** nothing in view mode, nothing into broken text, nothing that isn't JSON */
  export type Refuses = Expect<
    Invoke<typeof refusals, []>,
    "=",
    [true, '{"title": "Loops", ', { title: "Loops"; tags: ["loops"]; tutor: { mode: "hints" } }]
  >;
  export type Mirrors = Expect<Invoke<typeof mirrors, []>, "=", { title: "Arrays" }>;
}
