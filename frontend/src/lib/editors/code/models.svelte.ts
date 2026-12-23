import type { MonacoBinding } from "y-monaco";
import type { SharedUndo } from "./undo";
import type { Presence } from "./presence";

/**
 * One file as an editor shows it. Reactive: renaming it or changing
 * `readonly` updates every editor showing it.
 *
 * @example
 * const file = new EditableFile({ name: "main.py", parent: { path: "/" }, source });
 */
export class EditableFile {
  /** The file's name, without its folder. */
  name: string;
  /** `parent.path` and `name`, joined. Derived; set `name` to rename. */
  path: string;
  /** Whether the editor refuses typing. */
  readonly: boolean;
  /** The text an editor opens with, when there is no `sourceSync`. */
  source: string;
  /**
   * A shared Y.Text to bind the editor to instead. While it is set, the
   * editor shows and edits that, and `source` is not read.
   */
  sourceSync?: ConstructorParameters<typeof MonacoBinding>[0];
  /** The binding between the editor and `sourceSync`, once one is made. */
  syncBinding?: MonacoBinding;
  /**
   * The bound editor's undo history, which Ctrl+Z steps through. Something
   * that edits through the editor and must be one step of its own calls
   * `stopCapturing` before and after.
   */
  syncUndo?: SharedUndo;
  /**
   * Who else has `sourceSync` open, and who this person is to them: the
   * other people's carets the editor draws, and this person's it sends
   * (`presence.ts`). Unset, the editor draws nobody and sends nothing.
   */
  presence?: Presence;

  constructor({
    name,
    parent,
    source = "",
    sourceSync = undefined,
    readonly = false,
  }: Pick<EditableFile, "name"> & {
    parent: Pick<EditableFile, "path">;
  } & Partial<Pick<EditableFile, "source" | "readonly" | "sourceSync">>) {
    this.name = $state(name);
    this.path = $derived(`${parent.path}/${this.name}`);
    this.source = $state(source);
    this.readonly = $state(readonly);
    this.sourceSync = $state(sourceSync);
    this.syncBinding = $state(undefined);
    this.syncUndo = $state.raw(undefined);
    this.presence = $state.raw(undefined);
  }
}
