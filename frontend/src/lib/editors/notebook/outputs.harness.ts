/** What `outputs.ts`'s tests call. Imported by `outputs.ts` as a type only. */
import * as Y from "yjs";

import type { Output } from "./model";
import { NotebookText } from "./model";
import { START } from "./model.harness";
import { ASSET_MIME, coalesce, fromKernel, holdOutputs, inline, LIMIT, type Holding } from "./outputs";

/** A workspace's blob store, in memory: digests are made up, but stable per content. */
const memoryStore = () => {
  const blobs = new Map<string, { bytes: Uint8Array; mime: string }>();
  let puts = 0;
  return {
    blobs,
    puts: () => puts,
    put: async (bytes: Uint8Array, mime: string) => {
      puts++;
      const digest = `d${bytes.length}-${bytes.slice(0, 4).join(".")}-${bytes.at(-1)}`;
      blobs.set(digest, { bytes, mime });
      return digest;
    },
    get: async (digest: string) => {
      const entry = blobs.get(digest);
      if (!entry) throw new Error(`no ${digest}`);
      return new Blob([entry.bytes as BlobPart], { type: entry.mime });
    },
  };
};

const PNG = (() => {
  const bytes = new Uint8Array(30_000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) % 256;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
})();

/** What one cell running a plot and a long loop might print. */
const RUN: Output[] = [
  { output_type: "stream", name: "stdout", text: "starting\n" },
  ...Array.from({ length: 3000 }, (_, n): Output => ({ output_type: "stream", name: "stdout", text: `line ${n}\n` })),
  {
    output_type: "display_data",
    data: { "image/png": PNG, "text/plain": "<Figure size 640x480 with 1 Axes>" },
    metadata: {},
  },
  { output_type: "display_data", data: { "image/png": PNG.slice(0, 400) }, metadata: {} },
  { output_type: "execute_result", data: { "text/plain": "42" }, metadata: {}, execution_count: 1 },
  { output_type: "execute_result", data: { "text/html": "<b>x</b>".repeat(LIMIT), "text/plain": "<table>" }, metadata: {}, execution_count: 1 },
  { output_type: "display_data", data: { "application/json": { small: true } }, metadata: {} },
];

const size = (outputs: Output[]) => JSON.stringify(outputs).length;

/** The same JSON, whatever order its keys are in. */
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value !== null && typeof value === "object"
      ? `{${Object.keys(value)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
          .join(",")}}`
      : JSON.stringify(value);

/** A run's outputs, held: what the file keeps, and what comes back. */
export const holdLargeOutputs = async () => {
  const store = memoryStore();
  const heldOutputs = await holdOutputs(RUN, store.put);
  const holdings = heldOutputs.map((one) => (one.data as Record<string, unknown> | undefined)?.[ASSET_MIME] as Holding | undefined);
  const back = await inline(heldOutputs, store.get);
  return {
    outputs: heldOutputs.map((one) => one.output_type),
    heldMimes: holdings.map((one) => (one ? Object.keys(one.held) : [])),
    /** the figure keeps the kernel's text/plain; the bare picture gets one written */
    plain: heldOutputs.slice(1, 4).map((one) => String((one.data as Record<string, unknown>)?.["text/plain"]).slice(0, 13)),
    /** a long stream keeps its beginning in place */
    head: String(heldOutputs[0].text).startsWith("starting\nline 0\n") && String(heldOutputs[0].text).length <= 2048,
    smaller: size(heldOutputs) * 20 < size(RUN),
    storedCount: store.blobs.size,
    exact: canonical(back) === canonical(coalesce(RUN)),
  };
};

/** Nothing to store into: everything stays inline, prints merged as Jupyter does. */
export const offline = async () => {
  const heldOutputs = await holdOutputs(RUN, async () => {
    throw new Error("offline");
  });
  return {
    same: JSON.stringify(heldOutputs) === JSON.stringify(coalesce(RUN)),
    outputs: heldOutputs.length,
  };
};

/** Held twice: already-held outputs are left as they are. */
export const twice = async () => {
  const store = memoryStore();
  const once = await holdOutputs(RUN, store.put);
  const puts = store.puts();
  const again = await holdOutputs(once, store.put);
  return { same: JSON.stringify(once) === JSON.stringify(again), morePuts: store.puts() - puts };
};

/** A run's mark is written into the cell's metadata, next to what is there, and read back. */
export const markRun = async () => {
  const doc = new Y.Doc();
  const text = doc.getText("t");
  text.insert(0, START);
  const notebook = new NotebookText(text, { schedule: (callback) => callback() });
  const store = memoryStore();
  const heldOutputs = await holdOutputs(RUN, store.put);
  notebook.setOutputs("load", heldOutputs, 3, { kernel: "k1", at: "2026-12-04T00:00:00.000Z" });
  notebook.flush();
  const file = JSON.parse(text.toString());
  const cell = notebook.cells.find((one) => one.id === "load");
  const result = {
    runMark: cell?.runMark,
    count: cell?.count,
    metadata: file.cells[1].metadata,
    smallFile: text.length < 20_000,
  };
  notebook.destroy();
  return result;
};

/** The kernel's own form, a whole data URL: held all the same, and back as nbformat's bare base64. */
export const dataUrl = async () => {
  const store = memoryStore();
  const run: Output[] = [
    { output_type: "display_data", data: { "image/png": `data:image/png;base64,${PNG}` }, metadata: {} },
    { output_type: "display_data", data: { "image/png": "not base64 at all!" }, metadata: {} },
  ];
  const heldOutputs = await holdOutputs(run, store.put);
  const back = await inline(heldOutputs, store.get);
  return {
    heldMimes: heldOutputs.map((one) => Object.keys(((one.data as Record<string, unknown>)[ASSET_MIME] as Holding | undefined)?.held ?? {})),
    bare: (back[0].data as Record<string, unknown>)["image/png"] === PNG,
    untouched: JSON.stringify(back[1]) === JSON.stringify(run[1]),
  };
};

/** A notebook leaving the workspace -- a download, a zip -- has its bytes put back, and other files are as they are. */
export const downloadNotebook = async () => {
  const { gatherArchive } = await import("../../workspace/transfer");
  const store = memoryStore();
  const original = JSON.parse(START);
  original.cells[1].outputs = coalesce(RUN);
  const file = JSON.parse(START);
  file.cells[1].outputs = await holdOutputs(RUN, store.put);
  const text = `${JSON.stringify(file, null, 1)}\n`;
  const files: Record<string, string> = { "work/plot.ipynb": text, "work/notes.txt": "hello" };
  const workspace = {
    index: () => ({
      paths: () => ["work", ...Object.keys(files)],
      at: (path: string) => ({ type: path === "work" ? "folder" : "file" }),
    }),
    read: async (path: string) => ({ kind: "text", text: files[path] }),
    assets: { put: store.put, get: store.get },
  };
  const out = await gatherArchive(workspace as never, "work");
  const decodedFiles = Object.fromEntries(out.map((one) => [one.name, one.bytes && new TextDecoder().decode(one.bytes)]));
  return {
    names: out.map((one) => one.name),
    smallInside: text.length < 20_000,
    whole: canonical(JSON.parse(decodedFiles["work/plot.ipynb"]!)) === canonical(original),
    jupyterLayout: decodedFiles["work/plot.ipynb"]!.startsWith('{\n "cells": [') && decodedFiles["work/plot.ipynb"]!.endsWith("}\n"),
    notes: decodedFiles["work/notes.txt"],
  };
};

/** The kernel's stdout, a line at a time with no newlines, becomes one Jupyter stream with them. */
export const kernelLines = () =>
  coalesce(
    [
      { output_type: "stream", name: "stdout", text: "line 0" },
      { output_type: "stream", name: "stdout", text: "line 1" },
      { output_type: "stream", name: "stderr", text: "careful\n" },
    ].map(fromKernel),
  );
