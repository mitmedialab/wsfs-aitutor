/**
 * Where a board's pictures go: the workspace's blob store, NOT the document.
 *
 * tldraw's default is to put a pasted image into the asset record as a
 * base64 data URL -- which would put megabytes into the live Liveblocks doc
 * and into every version of the file. Instead an asset's `src` names the
 * bytes by hash, `asset:wsfs-<sha256>`, and the bytes are uploaded once.
 * (`asset:` because tldraw validates an asset's src as a URL and accepts only
 * http, https, data and asset.)
 *
 * Reading them back needs the workspace's authorisation, which an `<img src>`
 * cannot carry, so `resolve` fetches them and hands tldraw an object URL,
 * cached per hash (a hash never changes what it names).
 */
import type { TLAsset, TLAssetStore } from "tldraw";

export const ASSET = "asset:wsfs-";

export type AssetHost = {
  put: (bytes: Uint8Array, mime: string, purpose: string) => Promise<string>;
  get: (digest: string) => Promise<Blob>;
};

const resolved = new Map<string, Promise<string | null>>();

export const digestIn = (src: string | null | undefined) =>
  src?.startsWith(ASSET) ? src.slice(ASSET.length) : undefined;

/** An object URL for an asset the workspace holds, fetched once. */
export function objectUrlFor(host: AssetHost, digest: string) {
  let held = resolved.get(digest);
  if (!held) {
    held = host
      .get(digest)
      .then((blob) => URL.createObjectURL(blob))
      .catch(() => {
        resolved.delete(digest); // let a later look try again
        return null;
      });
    resolved.set(digest, held);
  }
  return held;
}

/** Upload bytes and return the `src` an asset should carry. */
export async function uploaded(host: AssetHost, blob: Blob, purpose: string) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const digest = await host.put(bytes, blob.type || "application/octet-stream", purpose);
  // Already in hand: no need to fetch it back to show it.
  resolved.set(digest, Promise.resolve(URL.createObjectURL(blob)));
  return `${ASSET}${digest}`;
}

export function assetStore(host: AssetHost): TLAssetStore {
  return {
    upload: async (_asset: TLAsset, file: File) => ({
      src: await uploaded(host, file, "board"),
    }),
    resolve: (asset) => {
      const src = asset.props.src;
      const digest = digestIn(src);
      return digest ? objectUrlFor(host, digest) : src;
    },
  };
}
