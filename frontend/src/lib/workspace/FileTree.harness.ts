/**
 * What `FileTree.svelte`'s test snippets are handed, as `h`. Imported by the
 * component as a type only, so it never reaches a build.
 */
import { Model } from "./FileTree.svelte";
import { index as indexOf } from "../wsfs/paths";
import { setHeaderFor } from "./headers";
import type { Metadata } from "../wsfs/contract";

export { frames, needsRealLayout, sleep } from "$lib/harness";

/**
 * A workspace that holds three entries and refuses every gesture.
 *
 * The panel is what is under test, not the filesystem behind it: every
 * mutation here returns a promise that never settles, so a click that would
 * write is drawn exactly as it is drawn in the app -- the tree moves first,
 * the workspace is told after -- without a server to tell.
 */
const entryAt = (
  id: string,
  name: string,
  type: "file" | "folder",
  parent: string | null = null,
): Metadata => ({
  id,
  name,
  type,
  parent,
  name_version: id,
  parent_version: id,
  deleted_version: id,
  content_version: null,
  modified: null as never,
});

const workspaceWith = (view: ReadonlyMap<string, Metadata>) => {
  const pending = () => new Promise<never>(() => {});
  const submitting = () => ({ transaction: "test", settled: pending() });
  return {
    entries: () => view,
    index: () => indexOf(view),
    watch: () => () => {},
    read: () => pending(),
    create: () => ({ ...submitting(), entry: "new" }) as never,
    folder: () => ({ ...submitting(), entry: "new" }) as never,
    move: submitting,
    remove: submitting,
    room: {
      settle: () => pending(),
      warm: () => pending(),
      stored: () => pending(),
      handOver: () => pending(),
    },
  } as never;
};

/** `main.py` beside a `lib/` holding one file, which is enough of both. */
const workspace = (file = "main.py") =>
  workspaceWith(
    new Map([
      ["a", entryAt("a", file, "file")],
      ["b", entryAt("b", "lib", "folder")],
      ["c", entryAt("c", "util.py", "file", "b")],
    ]),
  );

export const writable = () => new Model(workspace());

/**
 * Told at BOTH levels, which is how a consumer is meant to say it: the model
 * so the tree is built without the gestures, the prop so the panel offers
 * nothing that uses them. See `Model.readonly`.
 */
export const sealed = () => new Model(workspace(), { readonly: true });

/**
 * A tree whose file has a problem attached to it.
 *
 * The header table is by NAME and global to the module, with no way to take
 * an entry back out -- so this uses a name no other test's tree has, rather
 * than `main.py`, and every other test keeps an unclaimed file.
 */
export const SPOKEN_FOR = "greet.py";
export const spokenFor = () => {
  setHeaderFor(SPOKEN_FOR, "## Write a program that greets somebody");
  return new Model(workspace(SPOKEN_FOR));
};

/** Long enough for the tree to have drawn its rows. */
export const drawn = () => new Promise<void>((done) => setTimeout(done, 250));

/** The tree draws its rows in a shadow root, so nothing finds them by luck. */
export const rows = (panel: HTMLElement): HTMLElement[] => {
  const host = panel.querySelector("file-tree-container");
  const root = host?.shadowRoot;
  if (!root) throw new Error("the tree drew no shadow root");
  return [...root.querySelectorAll<HTMLElement>('[data-type="item"]')];
};

export const pathsIn = (panel: HTMLElement) =>
  rows(panel).map((row) => row.dataset.itemPath);

export const rowFor = (panel: HTMLElement, path: string): HTMLElement => {
  const found = rows(panel).find((row) => row.dataset.itemPath === path);
  if (!found)
    throw new Error(
      `no row for ${path}; the tree drew ${pathsIn(panel).join(", ")}`,
    );
  return found;
};

/** The rename input a new entry is named in, while it is being named. */
export const naming = (panel: HTMLElement) =>
  panel
    .querySelector("file-tree-container")
    ?.shadowRoot?.querySelector("[data-item-rename-input]") ?? null;

/**
 * A right click where the row is, as a composed event.
 *
 * `composed` is not decoration: the panel reads `composedPath()` to find
 * which row was clicked, and an event without it never leaves the tree's
 * shadow root to be heard at all.
 */
export const rightClick = (row: HTMLElement) => {
  const box = row.getBoundingClientRect();
  row.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      composed: true,
      cancelable: true,
      button: 2,
      clientX: box.left + 8,
      clientY: box.top + box.height / 2,
    }),
  );
};

export const menuIn = (panel: HTMLElement): HTMLElement | null =>
  panel.querySelector('[data-file-tree-context-menu-root="true"]');

export const labelsIn = (panel: HTMLElement): string[] =>
  [...(menuIn(panel)?.querySelectorAll("button") ?? [])].map((button) =>
    (button.textContent ?? "").trim(),
  );

/** What the menu SAYS, as opposed to what it offers to do. */
export const notesIn = (panel: HTMLElement): string[] =>
  [...(menuIn(panel)?.querySelectorAll("p") ?? [])].map((note) =>
    (note.textContent ?? "").trim(),
  );

/** Every label the panel's own chrome offers, menus excluded. */
export const chromeLabels = (panel: HTMLElement): string[] =>
  [...panel.querySelectorAll<HTMLElement>("button")]
    .filter((button) => menuIn(panel)?.contains(button) !== true)
    .map((button) => (button.textContent ?? "").trim());

export const buttonNamed = (panel: HTMLElement, label: string): HTMLElement => {
  const found = [...panel.querySelectorAll<HTMLElement>("button")].find(
    (button) => (button.textContent ?? "").trim() === label,
  );
  if (!found) throw new Error(`no button reading "${label}"`);
  return found;
};
