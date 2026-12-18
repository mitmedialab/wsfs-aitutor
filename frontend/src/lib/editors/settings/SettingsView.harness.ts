/**
 * What `SettingsView.svelte`'s test snippets are handed, as `h`. Imported by
 * the component as a type only, so it never reaches a build.
 *
 * Everything here is made up: an activity's settings with a title, a slug,
 * a release date, tags and how its tutor answers, in the shape pydantic
 * writes a model's JSON Schema (`$defs`, `$ref`, `anyOf` with null).
 */
import * as Y from "yjs";
import type { Problem, WatchedState } from "../../client";
import { layout } from "../../json/document";
import type { Json } from "../../json/parse";
import { WatchedFiles } from "./watched.svelte";

export { frames, sleep } from "$lib/harness";
export { when } from "./problems";

/** A made-up activity's settings, as pydantic would describe them. */
export const SCHEMA = {
  $defs: {
    TutorMode: {
      enum: ["hints", "socratic", "off"],
      title: "TutorMode",
      type: "string",
    },
    Tutor: {
      properties: {
        mode: { $ref: "#/$defs/TutorMode", default: "hints", description: "How the tutor answers a question." },
      },
      required: ["mode"],
      title: "Tutor",
      type: "object",
    },
  },
  properties: {
    title: { title: "Title", type: "string" },
    slug: { title: "Slug", type: "string", description: "Lowercase letters, digits and dashes." },
    release: {
      anyOf: [{ format: "date", type: "string" }, { type: "null" }],
      default: null,
      title: "Release",
    },
    tags: { items: { type: "string" }, title: "Tags", type: "array" },
    tutor: { $ref: "#/$defs/Tutor" },
  },
  required: ["title", "slug", "tags", "tutor"],
  title: "ActivitySettings",
  type: "object",
} as const;

/** The settings file the tests open, unless they say otherwise. */
export const SETTINGS = {
  title: "Loops, part 2",
  slug: "loops-2",
  release: null,
  tags: ["loops", "practice"],
  tutor: { mode: "hints" },
};

/**
 * A list of objects, as pydantic describes `starter_files` in an activity's
 * settings: each a required path and an optional path of what is shown
 * above it, titled for staff.
 */
export const STARTERS_SCHEMA = {
  $defs: {
    StarterFileSetting: {
      additionalProperties: false,
      properties: {
        path: { title: "File or folder", type: "string", description: "A file in this activity's files." },
        metadata: {
          anyOf: [{ type: "string" }, { type: "null" }],
          default: null,
          title: "Shown above it",
          description: "A markdown file shown above it.",
        },
      },
      required: ["path"],
      title: "Starter file",
      type: "object",
    },
  },
  properties: {
    starter_files: {
      items: { $ref: "#/$defs/StarterFileSetting" },
      title: "Starter files",
      type: "array",
    },
  },
  title: "ActivitySettings",
  type: "object",
} as const;

/** Two starter files, one with a file shown above it. */
export const STARTERS: { starter_files: Record<string, string>[] } = {
  starter_files: [{ path: "/activity/main.py", metadata: "/activity/INSTRUCTIONS.md" }, { path: "/activity/data/" }],
};

/** A file's shared text, holding `content` (laid out as the app writes JSON, when it isn't already text). */
export const textOf = (content: Json | string = SETTINGS) => {
  const text = new Y.Doc().getText("file");
  text.insert(0, typeof content === "string" ? content : `${layout(content)}\n`);
  return text;
};

/** The file's value, read back out of its text. */
export const valueIn = (text: Y.Text) => JSON.parse(text.toString());

/** Made-up version ids: an older one, what the file holds now, and one written after it. */
export const BEFORE = "00000000-0000-4000-8000-000000000001";
export const NOW = "00000000-0000-4000-8000-000000000002";
export const LATER = "00000000-0000-4000-8000-000000000003";

/** When the version in effect took effect, in the tests that have one; and when a later one did. */
export const SINCE = "2026-12-01T15:00:00Z";
export const LATER_SINCE = "2026-12-02T09:30:00Z";

/** `settings.json` as the server would say it stands: in effect now, unless told otherwise. */
export const stateOf = (overrides: Partial<WatchedState> = {}): WatchedState => ({
  name: "settings.json",
  current: NOW,
  looked_at: NOW,
  in_effect: NOW,
  in_effect_since: SINCE,
  problems: [],
  schema: SCHEMA as unknown as Record<string, unknown>,
  ...overrides,
});

/** Refused: the server looked at the version the file holds, and these keep it from taking effect. */
export const refused = (problems: Problem[]) =>
  stateOf({ in_effect: BEFORE, problems });

/**
 * The workspace's watched files, answering `states` rather than asking a
 * server -- until `answer` says what to answer from then on -- and counting
 * the asking. It follows a write within a few tens of milliseconds.
 */
export const watchedWith = (states: WatchedState[]) => {
  let asked = 0;
  let answering = states;
  const watched = new WatchedFiles("workspace-1", {
    fetch: async () => (asked++, answering),
    timing: { settle: 20, every: 20, tries: 20 },
  });
  return {
    watched,
    asked: () => asked,
    answer: (next: WatchedState[]) => void (answering = next),
  };
};

/** The field a path names, as the form draws it. */
export const fieldAt = (root: HTMLElement, path: string) =>
  root.querySelector<HTMLElement>(`[data-path="${path}"]`);

/** The input (or select) a field draws its value in. */
export const inputAt = (root: HTMLElement, path: string) =>
  fieldAt(root, path)?.querySelector<HTMLInputElement | HTMLSelectElement>("input, select") ?? null;

/** Every message the form shows at a field, by its path. */
export const messagesAt = (root: HTMLElement, path: string) =>
  [...(fieldAt(root, path)?.querySelectorAll<HTMLElement>(':scope > [data-region="field-problem"]') ?? [])].map(
    (one) => ({ text: one.textContent, blocks: one.dataset.blocks }),
  );

/** What the top of the form says. */
export const standingIn = (root: HTMLElement) =>
  root.querySelector('[data-region="settings-standing-words"]')?.textContent?.replace(/\s+/g, " ").trim() ?? "";

/** The problems listed at the top of the form, rather than at a field. */
export const topProblems = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>('[data-region="settings-problem"]')].map((one) => ({
    text: one.textContent?.replace(/\s+/g, " ").trim(),
    blocks: one.dataset.blocks,
  }));
