/**
 * The pictures a Markdown file shows: files of the workspace, read as any
 * file is and shown from memory, and shown again when one of them changes.
 */
import type { Workspace } from "../../wsfs";
import type { Payload } from "../../wsfs/content";
import { targetOf } from "./addresses";

/** What of a workspace the pictures need. */
export type PictureFiles = Pick<Workspace, "read" | "watch" | "index">;

/**
 * An address for a picture's bytes, for an `<img>` and nothing else.
 *
 * AN ADDRESS SOMEBODY MAY OPEN IN A TAB OF ITS OWN, from the picture's menu,
 * where `blob:` is one of the app's own pages: a file of HTML named
 * `chart.png`, or an SVG with a script in it, would run there as the app. So
 * bytes are always called a PNG (an `<img>` looks at what they are, and a tab
 * believes the name), and SVG, which is text, goes in a `data:` address, which
 * belongs to nobody.
 */
const addressOf = (path: string, payload: Payload): string | undefined => {
  const isSvg = path.toLowerCase().endsWith(".svg");
  if (payload.kind === "text") return isSvg ? `data:image/svg+xml,${encodeURIComponent(payload.text)}` : undefined;
  if (payload.missing) return undefined;
  if (isSvg) return `data:image/svg+xml,${encodeURIComponent(new TextDecoder().decode(payload.bytes))}`;
  return URL.createObjectURL(new Blob([new Uint8Array(payload.bytes)], { type: "image/png" }));
};

/** Whose file it was when it was read, and where it can be seen. One that could not be read is read again the next time it is shown. */
type Read = { entry: string | undefined; address: Promise<string | undefined>; hasFailed?: boolean };

/** The pictures of one preview. `show` them each time it is drawn, and `dispose` of them with it. */
export class Pictures {
  readonly #files: PictureFiles;
  /** By path. */
  readonly #read = new Map<string, Read>();
  readonly #stop: () => unknown;

  /** `onChange` is called when a file shown here has changed, moved or come to be: show them again. */
  constructor(files: PictureFiles, onChange: () => void) {
    this.#files = files;
    this.#stop = files.watch((changes) => {
      const changed = new Set<string>(changes.map(({ entry }) => entry));
      const stale = [...this.#read].filter(([path, { entry }]) => {
        const now = files.index().at(path)?.id;
        return now !== entry || (entry !== undefined && changed.has(entry));
      });
      stale.forEach(([path]) => this.#forget(path));
      if (stale.length > 0) onChange();
    });
  }

  /** Every picture under `root` shown, for the file at `path`, that isn't yet as it is now. */
  show(root: HTMLElement, path: string) {
    for (const image of root.querySelectorAll<HTMLImageElement>("img[data-address]")) {
      const target = targetOf(image.dataset.address ?? "", path);
      if (target?.to !== "file" || target.path === "") continue;
      const known = this.#at(target.path);
      void known.address.then((address) => {
        // The file has changed since, and somebody else is reading what it is now.
        if (this.#read.get(target.path) !== known) return;
        if (address === undefined) image.removeAttribute("src");
        else if (image.src !== address) image.src = address;
      });
    }
  }

  #at(path: string): Read {
    const known = this.#read.get(path);
    if (known && !known.hasFailed) return known;
    const read: Read = {
      entry: this.#files.index().at(path)?.id,
      address: this.#files.read(path).then(
        (payload) => payload && addressOf(path, payload),
        () => {
          read.hasFailed = true;
          return undefined;
        },
      ),
    };
    this.#read.set(path, read);
    return read;
  }

  #forget(path: string) {
    void this.#read.get(path)?.address.then((address) => address && URL.revokeObjectURL(address));
    this.#read.delete(path);
  }

  dispose() {
    this.#stop();
    for (const path of [...this.#read.keys()]) this.#forget(path);
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { shownAfter } from "./pictures.harness";

declare namespace Pictures {
  /** The picture shown, by which read of the file it is from. */
  export type Reads = Table<
    typeof shownAfter,
    [
      /** read once, however often it is shown */
      [args: [steps: ["answer the last", "show"]], expected: { picture: "0"; reads: 1 }],
      [args: [steps: ["answer the last", "change", "answer the last"]], expected: { picture: "1"; reads: 2 }],
      /** the old picture, slow to arrive, doesn't take the place of the new */
      [args: [steps: ["change", "answer the last", "answer the first"]], expected: { picture: "1"; reads: 2 }],
      /** one that could not be read is read again, when it is shown again or has changed */
      [args: [steps: ["fail the last", "show", "answer the last"]], expected: { picture: "1"; reads: 2 }],
      [args: [steps: ["fail the last", "change", "answer the last"]], expected: { picture: "1"; reads: 2 }],
    ]
  >;
}
