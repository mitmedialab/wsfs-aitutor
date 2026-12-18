<!--
  @component
  A file that is not text: an image if its bytes are one (whatever it was
  stored as), else its type and size and a Download button. Says so when the
  server no longer has the bytes.
-->
<script lang="ts">
  import DownloadIcon from "@lucide/svelte/icons/download";
  import FileXIcon from "@lucide/svelte/icons/file-x";
  import { Button } from "../components/ui/button";
  import type { Payload } from "../wsfs";

  let {
    path,
    payload,
  }: {
    /** The file's path: its name for downloads, and its extension as a last guess at the type. */
    path: string;
    /** What the workspace read for it. Text shows "Nothing to preview." */
    payload: Payload;
  } = $props();

  const binary = $derived(payload.kind === "binary" ? payload : undefined);

  /**
   * WHAT THE BYTES ARE, NOT WHAT THEY WERE STORED AS. A file a student's
   * program writes (`plt.savefig("chart.png")`) is often stored as
   * `text/plain` or `application/octet-stream`, so the stored mime type alone
   * would never show it. Recognizable image bytes win; failing that, an image
   * extension is worth a try. Either way the browser has the last word: bytes
   * that do not decode fall back to the download below (see `failedSource`).
   */
  const SIGNATURES: [string, number[]][] = [
    ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    ["image/jpeg", [0xff, 0xd8, 0xff]],
    ["image/gif", [0x47, 0x49, 0x46, 0x38]],
    ["image/bmp", [0x42, 0x4d]],
  ];
  const EXTENSIONS: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    bmp: "image/bmp",
    webp: "image/webp",
  };
  const imageType = (bytes: Uint8Array, mime: string): string | undefined => {
    const head = bytes.subarray(0, 12);
    for (const [type, signature] of SIGNATURES)
      if (signature.every((byte, i) => head[i] === byte)) return type;
    const isWebp =
      String.fromCharCode(...head.slice(0, 4)) === "RIFF" &&
      String.fromCharCode(...head.slice(8, 12)) === "WEBP";
    if (isWebp) return "image/webp";
    if (mime.startsWith("image/") && mime !== "image/svg+xml") return mime;
    return EXTENSIONS[path.split(".").pop()?.toLowerCase() ?? ""];
  };

  const image = $derived(
    binary && !binary.missing ? imageType(binary.bytes, binary.mime) : undefined,
  );

  /**
   * Revoked when the panel goes away, because an object URL outlives the
   * component that made it and holds its bytes alive with it.
   */
  const source = $derived.by(() => {
    if (!binary || binary.missing) return undefined;
    const bytesCopy = new Uint8Array(binary.bytes);
    const url = URL.createObjectURL(new Blob([bytesCopy], { type: image ?? binary.mime }));
    return url;
  });

  $effect(() => () => {
    if (source) URL.revokeObjectURL(source);
  });

  /** Bytes that looked like an image but would not decode -- e.g. a file a
   *  student's program wrote halfway, or wrote text into under a .png name. */
  let failedSource = $state<string | undefined>(undefined);
  const imageVisible = $derived(image !== undefined && failedSource !== source);
</script>

<div class="bg-background grid h-full place-items-center overflow-auto p-4">
  {#if !binary}
    <p class="text-muted-foreground text-sm">Nothing to preview.</p>
  {:else if binary.missing}
    <div class="text-muted-foreground grid place-items-center gap-2 text-center" data-region="missing-blob">
      <FileXIcon class="size-12" />
      <p class="text-foreground text-lg">File not found</p>
      <p class="text-sm">
        The contents of {path} are no longer stored, so there is nothing to show.
      </p>
    </div>
  {:else if imageVisible && source}
    <img
      src={source}
      alt={path}
      class="max-h-full max-w-full"
      onerror={() => (failedSource = source)}
    />
  {:else}
    {#if image && failedSource === source}
      <p class="text-muted-foreground mb-2 text-sm" data-region="undecodable-image">
        {path} could not be shown as an image; its bytes may be incomplete or not an image.
      </p>
    {/if}
    <p class="text-muted-foreground flex items-center gap-2 text-sm">
      {binary.mime} · {binary.bytes.byteLength} bytes
      {#if source}
        <Button href={source} download={path} variant="outline" size="xs">
          <DownloadIcon />
          Download
        </Button>
      {/if}
    </p>
  {/if}
</div>
