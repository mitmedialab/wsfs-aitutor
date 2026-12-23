/**
 * What a run leaves in the file -- and what it leaves in the workspace's
 * blob store instead.
 *
 * A notebook's outputs are part of its JSON text, and that text is shared
 * live, kept in every version and read by everyone with the file open. A
 * matplotlib figure is ~50 KB of base64; a loop that prints is megabytes.
 * So, as a board's pictures are (`whiteboard/assets.ts`), the bytes go to
 * the workspace's store, once, named by their sha256, and the output keeps
 * a reference.
 *
 * The file stays a notebook Jupyter opens. A reference is one more entry in
 * the output's mime bundle, under a vendor type of its own:
 *
 *   "data": {
 *     "text/plain": ["<Figure size 640x480 with 1 Axes>"],
 *     "application/vnd.wsfs.asset+json": {
 *       "held": { "image/png": { "digest": "9f2c…", "size": 48213, "encoding": "base64" } }
 *     }
 *   }
 *
 * Jupyter shows the richest type it knows, so elsewhere this reads as its
 * `text/plain` -- which is written when the kernel gave none -- the way a
 * widget's output, which also names state held elsewhere, does. `inline`
 * puts the bytes back exactly, for a file that leaves the workspace.
 *
 * Every picture is held, whatever its size: a few hundred bytes of base64 in
 * the file's text is still a line nobody can read. Text and JSON are held
 * past `LIMIT`. A stream past `LIMIT` keeps its first lines in place, and
 * the whole of it is held in a `display_data` right after it, so the file
 * still shows how the output began.
 *
 * If storing fails -- offline, say -- the output is kept inline: a file that
 * is too big is better than a figure that is gone.
 */
import type { Output } from "./model";

/** The mime type an output's held bytes are referenced under, in its bundle: its value is a {@link Holding}. */
export const ASSET_MIME = "application/vnd.wsfs.asset+json";
/** Text and JSON past this many characters is held rather than written. */
export const LIMIT = 16 * 1024;
/** How much of a long stream stays in place. */
export const HEAD = 2 * 1024;

/** One value of a mime bundle, held in the store. */
export type Ref = {
  /** Its sha256 in the workspace's store. */
  digest: string;
  /** How many bytes are stored. */
  size: number;
  /** How the value was written in the bundle: base64 (pictures), text, or JSON. */
  encoding: "base64" | "text" | "json";
};
/** What an output's {@link ASSET_MIME} entry says: which of its mime types are held, and where. */
export type Holding = {
  /** Each held mime type's bytes, by mime type. */
  held: Record<string, Ref>;
  /** `text/plain` was written here, not by the kernel: it goes when the bytes come back. */
  plain?: "added";
  /** The whole of the stream just before, of this name. */
  stream?: string;
};

/** Store bytes in the workspace's store, for a purpose (`figure`): their sha256. */
export type Put = (
  bytes: Uint8Array,
  mime: string,
  purpose: string,
) => Promise<string>;
/** Fetch stored bytes by sha256. */
export type Get = (digest: string) => Promise<Blob>;

/** A mime type whose bundle value is base64 of bytes, per nbformat. */
export const isBinary = (mime: string) =>
  (mime.startsWith("image/") && mime !== "image/svg+xml") ||
  mime.startsWith("audio/") ||
  mime.startsWith("video/") ||
  mime === "application/pdf";

const isJson = (mime: string) => /(^application\/|\+)json$/.test(mime);

const joinText = (value: unknown) =>
  Array.isArray(value)
    ? value.join("")
    : typeof value === "string"
      ? value
      : "";

/**
 * nbformat's base64 is bare; this app's kernel has written whole data URLs
 * (`data:image/png;base64,...`), which Jupyter cannot show -- read either.
 */
export const bareBase64 = (value: string) =>
  value.replace(/^data:[^;,]*;base64,/, "").replace(/\s+/g, "");

const fromBase64 = (base64: string) => {
  const binary = atob(bareBase64(base64));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

const kb = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;

/**
 * An output as the kernel hands it over, as Jupyter writes it. The kernel
 * gives stdout a line at a time with its newline taken off -- its terminal
 * draws each chunk as a line of its own -- where a Jupyter stream's text is
 * what was printed, newlines and all. (A last line printed with no newline
 * gains one: the kernel does not say which it was.)
 */
export const fromKernel = (output: Output): Output =>
  output.output_type === "stream" && typeof output.text === "string" && !output.text.endsWith("\n")
    ? { ...output, text: `${output.text}\n` }
    : output;

/**
 * Jupyter's habit: consecutive prints to one stream are one output. One that
 * says when it came (`at`, `workspace/going-runs.ts`) begins another.
 */
export const coalesce = (outputs: Output[]): Output[] => {
  const out: Output[] = [];
  for (const output of outputs) {
    const last = out.at(-1);
    if (
      output.output_type === "stream" &&
      last?.output_type === "stream" &&
      last.name === output.name &&
      !("at" in output)
    )
      out[out.length - 1] = {
        ...last,
        text: joinText(last.text) + joinText(output.text),
      };
    else out.push(output);
  }
  return out;
};

/**
 * What a run's outputs become in the file: bytes and long text held in the
 * workspace. A code file's run is kept this way too (`workspace/recording.ts`),
 * with a `purpose` of its own, and its text in place however long (`limit`).
 */
export async function holdOutputs(
  outputs: Output[],
  put: Put,
  { purpose = "notebook-output", limit = LIMIT }: { purpose?: string; limit?: number } = {},
): Promise<Output[]> {
  const store = async (bytes: Uint8Array, mime: string) => {
    try {
      return await put(bytes, mime, purpose);
    } catch {
      return undefined;
    }
  };
  const text = (value: string) => new TextEncoder().encode(value);

  const outputLists = await Promise.all(
    coalesce(outputs).map(async (output): Promise<Output[]> => {
      if (output.output_type === "stream") {
        const whole = joinText(output.text);
        if (whole.length <= limit) return [output];
        const bytes = text(whole);
        const digest = await store(bytes, "text/plain");
        if (digest === undefined) return [output];
        // Up to a line's end, where there is one near.
        const cut = whole.lastIndexOf("\n", HEAD) + 1 || HEAD;
        const holding: Holding = {
          held: {
            "text/plain": { digest, size: bytes.length, encoding: "text" },
          },
          stream: String(output.name),
        };
        return [
          { ...output, text: whole.slice(0, cut) },
          {
            output_type: "display_data",
            data: {
              "text/plain": `… ${kb(bytes.length - text(whole.slice(0, cut)).length)} more of ${output.name}, held in the workspace`,
              [ASSET_MIME]: holding,
            },
            metadata: {},
          },
        ];
      }
      if (
        output.output_type !== "display_data" &&
        output.output_type !== "execute_result"
      )
        return [output];
      const data = { ...((output.data ?? {}) as Record<string, unknown>) };
      if (data[ASSET_MIME] !== undefined) return [output];
      const holding: Holding = { held: {} };
      await Promise.all(
        Object.entries(data).map(async ([mime, value]) => {
          try {
            await one(mime, value);
          } catch {
            // Not what its type says (base64 that is not): left as it is.
          }
        }),
      );
      async function one(mime: string, value: unknown) {
        let ref: Ref | undefined;
        let bytes: Uint8Array;
        if (isBinary(mime) && typeof value === "string") {
          bytes = fromBase64(value);
          const digest = await store(bytes, mime);
          if (digest !== undefined)
            ref = { digest, size: bytes.length, encoding: "base64" };
        } else if (
          isJson(mime) &&
          typeof value === "object" &&
          value !== null
        ) {
          const json = JSON.stringify(value);
          if (json.length <= limit) return;
          bytes = text(json);
          const digest = await store(bytes, mime);
          if (digest !== undefined)
            ref = { digest, size: bytes.length, encoding: "json" };
        } else {
          const joinedText = joinText(value);
          if (joinedText.length <= limit) return;
          bytes = text(joinedText);
          const digest = await store(bytes, mime);
          if (digest !== undefined)
            ref = { digest, size: bytes.length, encoding: "text" };
        }
        if (ref === undefined) return;
        holding.held[mime] = ref;
        delete data[mime];
      }
      const mimes = Object.keys(holding.held);
      if (mimes.length === 0) return [output];
      if (data["text/plain"] === undefined) {
        data["text/plain"] = mimes
          .map(
            (mime) =>
              `[${mime}, ${kb(holding.held[mime].size)}, held in the workspace]`,
          )
          .join("\n");
        holding.plain = "added";
      }
      data[ASSET_MIME] = holding;
      return [{ ...output, data }];
    }),
  );
  return outputLists.flat();
}

/** The holding in an output, when it has one. */
export const holdingOf = (output: Output): Holding | undefined => {
  const value = (output.data as Record<string, unknown> | undefined)?.[
    ASSET_MIME
  ] as Holding | undefined;
  return value &&
    typeof value === "object" &&
    value.held &&
    typeof value.held === "object"
    ? value
    : undefined;
};

/**
 * The outputs as the kernel made them: every held value fetched and put
 * back, for a file that leaves the workspace. A value that cannot be
 * fetched stays a reference.
 */
export async function inline(outputs: Output[], get: Get): Promise<Output[]> {
  const out: Output[] = [];
  for (const output of outputs) {
    const holding = holdingOf(output);
    if (holding === undefined) {
      out.push(output);
      continue;
    }
    const values: Record<string, unknown> = {};
    try {
      for (const [mime, ref] of Object.entries(holding.held)) {
        const blob = await get(ref.digest);
        values[mime] =
          ref.encoding === "base64"
            ? toBase64(new Uint8Array(await blob.arrayBuffer()))
            : ref.encoding === "json"
              ? JSON.parse(await blob.text())
              : await blob.text();
      }
    } catch {
      out.push(output);
      continue;
    }
    const before = out.at(-1);
    if (
      holding.stream !== undefined &&
      before?.output_type === "stream" &&
      before.name === holding.stream
    ) {
      out[out.length - 1] = { ...before, text: values["text/plain"] };
      continue;
    }
    const data = { ...(output.data as Record<string, unknown>) };
    delete data[ASSET_MIME];
    if (holding.plain === "added") delete data["text/plain"];
    out.push({ ...output, data: { ...data, ...values } });
  }
  return out;
}

/**
 * A notebook's whole text with every held value put back -- what a
 * download is, so the file works in Jupyter. The text as it was when it is
 * not a notebook, or holds nothing.
 */
export async function inlineNotebook(text: string, get: Get): Promise<string> {
  if (!text.includes(ASSET_MIME)) return text;
  let notebook: { cells?: { outputs?: Output[] }[] };
  try {
    notebook = JSON.parse(text);
  } catch {
    return text;
  }
  if (!Array.isArray(notebook?.cells)) return text;
  for (const cell of notebook.cells)
    if (Array.isArray(cell?.outputs)) cell.outputs = await inline(cell.outputs, get);
  // Jupyter's own layout: one space, a newline at the end.
  return `${JSON.stringify(notebook, null, 1)}\n`;
}

// ── tests ────────────────────────────────────────────────────────────────────
import type {
  Expect,
  Invoke,
} from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { dataUrl, downloadNotebook, holdLargeOutputs, kernelLines, markRun, offline, twice } from "./outputs.harness";

declare namespace HeldOutputs {
  /**
   * a run that prints 3000 lines, draws a figure and shows a big table: the
   * pictures, the rest of the printing and the table go to the store, the
   * file keeps the beginning of the printing and a text/plain for each, it
   * is a twentieth of the size -- and the bytes come back exactly
   */
  export type LargeOutputs = Expect<
    Invoke<typeof holdLargeOutputs, []>,
    "=",
    {
      outputs: [
        "stream",
        "display_data",
        "display_data",
        "display_data",
        "execute_result",
        "execute_result",
        "display_data",
      ];
      heldMimes: [
        [],
        ["text/plain"],
        ["image/png"],
        ["image/png"],
        [],
        ["text/html"],
        [],
      ];
      plain: ["… 26 KB more ", "<Figure size ", "[image/png, 1"];
      head: true;
      smaller: true;
      storedCount: 4;
      exact: true;
    }
  >;

  /** with nowhere to store, nothing is lost: everything stays in the file */
  export type Offline = Expect<
    Invoke<typeof offline, []>,
    "=",
    { same: true; outputs: 6 }
  >;

  /** the kernel's data URLs are held too, and come back as Jupyter's bare base64; a value that is not base64 is left alone */
  export type DataUrl = Expect<
    Invoke<typeof dataUrl, []>,
    "=",
    { heldMimes: [["image/png"], []]; bare: true; untouched: true }
  >;

  /** downloaded, alone or in a zip, a notebook has its bytes back and is laid out as Jupyter lays it out; other files are as they were */
  export type Download = Expect<
    Invoke<typeof downloadNotebook, []>,
    "=",
    {
      names: ["work", "work/notes.txt", "work/plot.ipynb"];
      smallInside: true;
      whole: true;
      jupyterLayout: true;
      notes: "hello";
    }
  >;

  /** the kernel's stdout, a line at a time without newlines, is one Jupyter stream with them */
  export type KernelLines = Expect<
    Invoke<typeof kernelLines, []>,
    "=",
    [
      { output_type: "stream"; name: "stdout"; text: "line 0\nline 1\n" },
      { output_type: "stream"; name: "stderr"; text: "careful\n" },
    ]
  >;

  /** what is already held is left alone */
  export type Twice = Expect<
    Invoke<typeof twice, []>,
    "=",
    { same: true; morePuts: 0 }
  >;

  /** a run's kernel is marked in the cell's metadata and read back, and the file stays small */
  export type KernelMark = Expect<
    Invoke<typeof markRun, []>,
    "=",
    {
      runMark: { kernel: "k1"; at: "2026-12-04T00:00:00.000Z" };
      count: 3;
      metadata: {
        wsfs: { ran: { kernel: "k1"; at: "2026-12-04T00:00:00.000Z" } };
      };
      smallFile: true;
    }
  >;
}
