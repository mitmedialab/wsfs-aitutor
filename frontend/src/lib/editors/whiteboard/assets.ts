/**
 * Where a board's pictures go: the workspace's blob store, NOT the document.
 *
 * tldraw's default is to put a pasted image into the asset record as a
 * base64 data URL -- which would put megabytes into the file's live text
 * and into every version of the file. Instead an asset's `src` names the
 * bytes by hash, `asset:wsfs-<sha256>`, and the bytes are uploaded once.
 * (`asset:` because tldraw validates an asset's src as a URL and accepts only
 * http, https, data and asset.)
 *
 * Reading them back needs the workspace's authorization, which an `<img src>`
 * cannot carry, so `resolve` fetches them and hands tldraw an object URL,
 * cached per hash (a hash never changes what it names).
 */
import type { TLAsset, TLAssetStore } from "tldraw";

/** What an asset's `src` starts with when its bytes are in the workspace's store: the sha256 follows. */
export const ASSET = "asset:wsfs-";

/** The workspace's blob store, as a board uses it. */
export type AssetHost = {
  /** Store bytes for a purpose (`board`): their sha256. */
  put: (bytes: Uint8Array, mime: string, purpose: string) => Promise<string>;
  /** Fetch stored bytes by sha256. */
  get: (digest: string) => Promise<Blob>;
};

const resolutions = new Map<string, Promise<string | null>>();

/** The sha256 an asset's `src` names, or `undefined` for any other `src`. */
export const digestIn = (src: string | null | undefined) =>
  src?.startsWith(ASSET) ? src.slice(ASSET.length) : undefined;

/** An object URL for an asset the workspace holds, fetched once. */
export function objectUrlFor(host: AssetHost, digest: string) {
  let pending = resolutions.get(digest);
  if (!pending) {
    pending = host
      .get(digest)
      .then((blob) => URL.createObjectURL(blob))
      .catch(() => {
        resolutions.delete(digest); // let a later look try again
        return null;
      });
    resolutions.set(digest, pending);
  }
  return pending;
}

/** Upload bytes and return the `src` an asset should carry. */
export async function uploadAsset(host: AssetHost, blob: Blob, purpose: string) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const digest = await host.put(bytes, blob.type || "application/octet-stream", purpose);
  // Already in hand: no need to fetch it back to show it.
  resolutions.set(digest, Promise.resolve(URL.createObjectURL(blob)));
  return `${ASSET}${digest}`;
}

/** tldraw's asset store over the workspace's: uploads by hash, and resolves a hash to an object URL. */
export function assetStore(host: AssetHost): TLAssetStore {
  return {
    upload: async (_asset: TLAsset, file: File) => ({
      src: await uploadAsset(host, file, "board"),
    }),
    resolve: (asset) => {
      const src = asset.props.src;
      const digest = digestIn(src);
      return digest ? objectUrlFor(host, digest) : src;
    },
  };
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace digestIn {
  /** only a `src` the workspace's store holds names a digest; a data URL or a web address is left to tldraw */
  export type Digests = Table<
    typeof digestIn,
    [
      [args: [src: "asset:wsfs-9f2c"], expected: "9f2c"],
      [args: [src: "https://example.org/cat.png"], expected: undefined],
      [args: [src: "data:image/png;base64,AAAA"], expected: undefined],
      [args: [src: null], expected: undefined],
    ]
  >;
}
