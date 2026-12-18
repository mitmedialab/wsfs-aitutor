/**
 * What the person is doing, said to the add-ons as `action`.
 *
 * Every part of the workspace that sees somebody working says so through
 * `reportAction` -- an edit, a run, a question, a tab -- and `listen` covers the
 * rest: a plain click, key or scroll anywhere in the workspace. The kinds
 * are listed on `WorkspaceEvents` in `lib/addons`; `Workspace.svelte`
 * makes one of these and hands `reportAction` to every part that needs it.
 */
import type { Events, WorkspaceEvents } from "../addons";
import type { UserEdit } from "./edits";

/** At most one `interaction` per this many milliseconds. See `listen`. */
const STIR = 2_000;

/** One workspace's activity, said through its add-ons' `events`. */
export class Activity {
  readonly #events: Events<WorkspaceEvents>;
  #lastStir = 0;

  constructor(events: Events<WorkspaceEvents>) {
    this.#events = events;
  }

  /**
   * Anything the person did, wherever they did it.
   *
   * ONE DOOR, and everything that counts as working goes through it: typing
   * in a file, typing to the tutor, running something, opening a tab, or a
   * plain click anywhere in the workspace.
   *
   * Said to the add-ons, as `action`: the one place to hear what a person is
   * doing from. An arrow, so it can be handed around on its own.
   */
  readonly reportAction = (kind: string, what: Record<string, unknown> = {}) =>
    this.#events.say("action", { kind, what });

  /** Typing is acting: an edit of the person's own, said as `edit`. */
  readonly reportEdit = (edit: UserEdit) => {
    this.reportAction("edit", {
      did: edit.did,
      via: edit.via,
      offset: edit.at,
      removed: edit.removedLength,
      inserted: edit.insertedText.slice(0, 1_000),
      shared: edit.shared,
      version: edit.version,
    });
  };

  /**
   * A plain click, keystroke or scroll anywhere in the workspace.
   *
   * THE CATCH-ALL BEHIND `action`. The named doors -- an edit, a run, a
   * question -- cover the things worth naming; this covers the rest, because
   * somebody reading their own traceback, scrolling through their code or
   * dragging a panel is there, and working.
   *
   * Said at most every couple of seconds: unthrottled, it would be one per
   * keystroke on top of the edits already said.
   */
  #stir(how: string) {
    const at = Date.now();
    if (at - this.#lastStir < STIR) return;
    this.#lastStir = at;
    this.reportAction("interaction", { how });
  }

  /**
   * Hear plain clicks, keys and scrolls in `shell`; returns what stops it.
   *
   * Listened for imperatively, and on the shell rather than on the window.
   *
   * ON THE SHELL because the workspace is one region of somebody else's page,
   * and a click in their header is not this student working. IN CAPTURE
   * because a handler further in may stop the event -- an editor that
   * swallows keystrokes would otherwise make typing look like idleness. And
   * ADDED IN CODE rather than as attributes because a `<div>` carrying key
   * handlers is a thing every a11y linter is right to ask about, and the
   * answer here -- it is not a control, it is a room -- is not one an
   * attribute can give.
   */
  listen(on: HTMLElement): () => void {
    const pointer = () => this.#stir("pointer");
    const key = () => this.#stir("key");
    const wheel = () => this.#stir("wheel");
    on.addEventListener("pointerdown", pointer, true);
    on.addEventListener("keydown", key, true);
    on.addEventListener("wheel", wheel, { capture: true, passive: true });
    return () => {
      on.removeEventListener("pointerdown", pointer, true);
      on.removeEventListener("keydown", key, true);
      on.removeEventListener("wheel", wheel, true);
    };
  }
}
