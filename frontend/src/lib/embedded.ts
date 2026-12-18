/**
 * A course's or an activity's own files, open in a frame inside another page
 * of this app: the admin page's "Activity settings and files" and "Course
 * settings and files" panels. The framed page is `/app/embed/`
 * (`routes/app/embed/+page.svelte`); this is what both sides agree on: its
 * address, and what it says to the page around it.
 *
 * IN A FRAME, AND NOT MOUNTED IN THE ADMIN PAGE ITSELF, because the two pages
 * are two stylesheets that must not meet (`routes/(admin)/admin.css`). One
 * document holding both would put DaisyUI's component classes on the
 * workspace's markup and on the libraries it draws with -- `.input` on the
 * editor's find box, `.menu` on the file tree's menu, `.label` and `.steps`
 * in editors of their own -- and the workspace's base styles and font on the
 * admin page. A frame gives each its own document. What opens inside it is
 * what the workspace page opens, by the same component (`OpenWorkspace`).
 */

/** Which files a frame shows: an activity's, or a course's. */
export type Framed =
  | { files: "activity"; activity: string; open?: string }
  | { files: "course"; course: string; open?: string };

/**
 * The address of the framed page for `framed`: `/app/embed/?files=activity&activity=<id>`,
 * with `&open=<path>` for a file to open as it opens.
 */
export const framedUrl = (framed: Framed): string => {
  const query = new URLSearchParams({ files: framed.files });
  if (framed.files === "activity") query.set("activity", framed.activity);
  else query.set("course", framed.course);
  if (framed.open) query.set("open", framed.open);
  return `/app/embed/?${query}`;
};

/** What a framed page's address names, or nothing if it names no files it shows. */
export const framedFrom = (search: string): Framed | undefined => {
  const query = new URLSearchParams(search);
  const open = query.get("open") || undefined;
  const activity = query.get("activity");
  const course = query.get("course");
  if (query.get("files") === "activity" && activity) return { files: "activity", activity, ...(open && { open }) };
  if (query.get("files") === "course" && course) return { files: "course", course, ...(open && { open }) };
  return undefined;
};

/** The message a framed page posts to the page around it when its files change. */
export const CHANGED = "wsfs-aitutor:files-changed";

/**
 * Tells the page around this one that the files changed, by anybody. Nothing
 * when this page is not framed. Only to a page of this origin: nothing about
 * the files goes anywhere else.
 */
export const sayChanged = (from: Window) => {
  if (from.parent !== from) from.parent.postMessage({ type: CHANGED }, from.location.origin);
};

/** Whether `message` is `frame` saying its files changed: from that frame, of this origin. */
export const saysChanged = (message: MessageEvent, frame: HTMLIFrameElement | undefined): boolean =>
  frame !== undefined &&
  message.source === frame.contentWindow &&
  message.origin === window.location.origin &&
  message.data?.type === CHANGED;

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke } from "../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace framedUrl {
  /** an activity's files, with the file to open first */
  export type Activity = Expect<
    Invoke<typeof framedUrl, [{ files: "activity"; activity: "A1"; open: "settings.json" }]>,
    "=",
    "/app/embed/?files=activity&activity=A1&open=settings.json"
  >;
  /** a course's files, by the course, and nothing to open */
  export type Course = Expect<Invoke<typeof framedUrl, [{ files: "course"; course: "K1" }]>, "=", "/app/embed/?files=course&course=K1">;
}

declare namespace framedFrom {
  /** the address the admin page frames is read back as it was made */
  export type Activity = Expect<
    Invoke<typeof framedFrom, ["?files=activity&activity=A1&open=settings.json"]>,
    "=",
    { files: "activity"; activity: "A1"; open: "settings.json" }
  >;
  /** a course's files, nothing to open */
  export type Course = Expect<Invoke<typeof framedFrom, ["?files=course&course=K1"]>, "=", { files: "course"; course: "K1" }>;
  /** files that need an activity, without one, are nothing to show */
  export type Unnamed = Expect<Invoke<typeof framedFrom, ["?files=activity&course=K1"]>, "=", undefined>;
  /** a person's work is not shown in a frame */
  export type Work = Expect<Invoke<typeof framedFrom, ["?activity=A1"]>, "=", undefined>;
}
