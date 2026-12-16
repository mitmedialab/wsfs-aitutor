import { relative } from "../utils";

/**
 * A filesystem the editor reads without owning: see `Editor.provideFiles`
 * and this folder's README. Paths are workspace-relative.
 */
export type FileProvider = {
  /** Every file's path. Asked once, when mounted; `watch` says what changes after. */
  paths: () => Iterable<string> | Promise<Iterable<string>>;
  /**
   * A file's text. Asked only when something opens or imports the file, and
   * kept until `watch` says it `changed`.
   */
  read: (path: string) => string | Promise<string>;
  /** Save a file's text. Without it, an edit is kept in the editor alone. */
  write?: (path: string, text: string) => void | Promise<void>;
  /** Be told when files appear, change or go. Without it, the set never changes. */
  watch?: (listen: FileProvider.Listener) => FileProvider.Unsubscribe;
};

export namespace FileProvider {
  /** One file appearing, changing or going. */
  export type Change = {
    path: string;
    kind: "added" | "changed" | "removed";
  };
  /** Told each {@link Change}, as it happens. */
  export type Listener = (change: Change) => void;
  /** Stops a `watch`. */
  export type Unsubscribe = () => void;

  /** A {@link FileProvider} over a map in memory: what `Editor.registerFile` writes to. */
  export class Memory implements FileProvider {
    private contents = new Map<string, string>();
    private listeners = new Set<Listener>();

    paths = () => [...this.contents.keys()];

    read = (path: string) => {
      const content = this.contents.get(relative(path));
      if (content === undefined) throw new Error(`No such file: ${path}`);
      return content;
    };

    write = (path: string, text: string) => {
      const kind = this.contents.has(relative(path)) ? "changed" : "added";
      this.contents.set(relative(path), text);
      this.announce({ path: relative(path), kind });
    };

    remove = (path: string) => {
      if (!this.contents.delete(relative(path))) return;
      this.announce({ path: relative(path), kind: "removed" });
    };

    has = (path: string) => this.contents.has(relative(path));

    watch = (listen: Listener) => {
      this.listeners.add(listen);
      return () => this.listeners.delete(listen);
    };

    private announce = (change: Change) =>
      this.listeners.forEach((listen) => listen(change));
  }
}
