/**
 * What `model.svelte.ts`'s type tests call. Test code: imported as a type by
 * the module it tests, and a value only in the test suede.nests generates.
 * Every file here is made up.
 */
import * as Y from "yjs";
import { JsonDocument, PLAIN_FORMAT, layout } from "../../json/document";
import type { Json } from "../../json/parse";
import { DocumentModel } from "./model.svelte";

const FILE = { title: "Loops", tags: ["loops"], tutor: { mode: "hints" } };

/** A model over a made-up settings file's text, and the text. */
const opened = (content: Json | string = FILE, mode: "edit" | "view" = "edit") => {
  const text = new Y.Doc().getText("file");
  text.insert(0, typeof content === "string" ? content : `${layout(content)}\n`);
  const doc = new JsonDocument<Json | undefined>(text, PLAIN_FORMAT, { settle: false });
  return { text, doc, model: new DocumentModel(doc, mode), value: () => JSON.parse(text.toString()) };
};

/** Each of the form's kinds of change, made through the model: what the file says after them. */
export const changesThroughTheForm = () => {
  const { model, value } = opened();
  model.set({ path: "title" }, "While loops");
  model.set({ path: "tutor.mode" }, "socratic");
  model.insert({ path: "tags" }, 1, "practice");
  model.removeAt({ path: "tags" }, 0);
  model.set({ path: "release" }, "2026-12-01");
  model.remove({ path: "release" });
  model.set({ path: "limits.per_day" }, 3);
  model.insert({ path: "files" }, 0, "intro.py");
  return value();
};

/**
 * The person types "!" at the end of the title, in a box that still shows
 * the title as it was, while somebody else's word lands in it: both stay.
 */
export const typingKeepsSomebodyElses = () => {
  const { text, model, value } = opened();
  const at = text.toString().indexOf('"Loops"') + 1;
  text.insert(at, "While ");
  model.set({ path: "title" }, "Loops!");
  return value().title;
};

/** An empty file becomes an object at the first change. */
export const anEmptyFileBegins = () => {
  const { model, value } = opened("");
  model.set({ path: "tutor.mode" }, "off");
  return value();
};

/** In "view" mode, or over text that doesn't read, nothing is written. */
export const refusals = () => {
  const viewing = opened(FILE, "view");
  viewing.model.set({ path: "title" }, "Changed");
  viewing.model.insert({ path: "tags" }, 0, "x");
  const broken = opened('{"title": "Loops", ');
  broken.model.set({ path: "title" }, "Changed");
  const notANumber = opened();
  notANumber.model.set({ path: "count" }, Number.NaN);
  return [viewing.text.toString() === `${layout(FILE)}\n`, broken.text.toString(), notANumber.value()];
};

/** The model's data is what the document says, once read again. */
export const mirrors = () => {
  const { text, doc, model } = opened();
  text.delete(0, text.length);
  text.insert(0, '{"title": "Arrays"}');
  doc.flush();
  model.mirror();
  return model.data;
};
