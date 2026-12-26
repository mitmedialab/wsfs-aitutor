/**
 * What `MarkdownView.svelte`'s test snippets are handed, as `h`. Imported by
 * the component as a type only, so it never reaches a build.
 */
import * as Y from "yjs";
import type { Payload } from "../../wsfs/content";
import { render, type Block } from "./render";

import { sleep } from "$lib/harness";

export { sleep };

export const NOTES = "# Notes\n\nSome words.\n\n<details><summary>More</summary>\n\nThis is hidden.\n\n</details>\n";
export const LINKS =
  "Read [the plan](plan.md), [gone](./gone.md), [the end](#the-end), [the hidden](#hidden) or [no part](#nowhere), or [a site](https://example.com).\n\n" +
  "## The end\n\n<details><summary>More</summary>\n<details><summary>And more</summary>\n\n## Hidden\n\n</details>\n</details>\n";
/** What the stand-in for the worker can't get through. */
export const UNDRAWABLE = "UNDRAWABLE";

const FILES: Record<string, Payload> = {
  "notes/plan.md": { kind: "text", text: "" },
  "notes/chart.png": { kind: "binary", bytes: new Uint8Array([1]), mime: "text/html" },
  "plan.svg": { kind: "text", text: "<svg/>" },
};

type Draw = (source: string) => Promise<Block[]>;

/** `drawer`, but what it draws with doesn't load the first time. */
export const failingOnce = <D extends { draw: Draw }>(drawer: D): D => {
  let isLoaded = false;
  const draw: Draw = async (source) => {
    if (isLoaded) return drawer.draw(source);
    isLoaded = true;
    throw new Error("What draws Markdown could not be loaded");
  };
  return { ...drawer, draw };
};

type Listener = (changes: { entry: string; kind: string }[]) => void;

/**
 * `notes/README.md`, saying `source`, in a workspace of a few files, drawn
 * here rather than in a worker, in `drawsIn` ms. What was opened, drawn, when,
 * and given back is kept.
 */
export const fixture = (source: string, drawsIn = 0) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, source);
  const listeners = new Set<Listener>();
  const [opened, drawn, revoked]: string[][] = [[], [], []];
  const times: { from: number; to: number }[] = [];
  let made = 0;
  // jsdom has neither of these.
  Object.assign(URL, {
    createObjectURL: (blob: Blob) => `blob:${(made += 1)} ${blob.type}`,
    revokeObjectURL: (address: string) => void revoked!.push(address),
  });
  const kept = {
    opened,
    drawn,
    revoked,
    times,
    /** How often what draws was ended. */
    ended: 0,
    /** Somebody puts `words` where `was` is. */
    type: (was: string, words: string) => {
      const at = text.toString().indexOf(was);
      text.doc!.transact(() => (text.delete(at, was.length), text.insert(at, words)));
    },
    /** Somebody writes the file at `path` anew. */
    change: (path: string) => listeners.forEach((listener) => listener([{ entry: path, kind: "write" }])),
    props: {
      path: "notes/README.md",
      text,
      open: (path: string) => path in FILES && opened!.push(path) > 0,
      workspace: {
        read: async (path: string) => FILES[path],
        index: () => ({ at: (path: string) => (path in FILES ? { id: path } : undefined) }),
        watch: (listener: Listener) => (listeners.add(listener), () => listeners.delete(listener)),
      } as never,
      drawer: {
        draw: async (now: string) => {
          drawn!.push(now);
          const from = performance.now();
          if (drawsIn > 0) await sleep(drawsIn);
          times.push({ from, to: performance.now() });
          if (now.includes(UNDRAWABLE)) throw new Error("It takes too long to draw");
          return render(now);
        },
        took: () => drawsIn,
        end: () => void (kept.ended += 1),
      },
    },
  };
  return kept;
};
