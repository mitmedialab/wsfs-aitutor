/**
 * The admin routes, replaced where the generated client sits, for the tests
 * of panels that call `request` themselves. Imported by them as a type only,
 * so it never reaches a build.
 *
 * `request` looks each operation up on `DefaultService` when it is called,
 * so replacing the static method is enough to answer a panel without a
 * server. Every call is recorded, in order, with what `request` handed the
 * client: `{ requestBody }` for a body, the parameters themselves for a query.
 */
import { flushSync, mount, unmount, type Component } from "svelte";
import { ApiError, DefaultService } from "$lib/client";
import { addHistoryContextKey, type AddHistory } from "..";

export { sleep } from "$lib/harness";

type Operation = keyof typeof DefaultService;

export type Call = { name: Operation; args: any };

/**
 * Answers the operations named, each from the function given; anything it
 * throws is the refusal. Returns the calls, and `restore` to put the client
 * back.
 */
export const serve = (answers: Partial<Record<Operation, (args: any) => unknown>>) => {
  const calls: Call[] = [];
  const service = DefaultService as unknown as Record<string, unknown>;
  const originals = new Map<string, unknown>();
  for (const [name, answer] of Object.entries(answers)) {
    originals.set(name, service[name]);
    service[name] = (args: unknown) => {
      calls.push({ name: name as Operation, args });
      try {
        return Promise.resolve(answer!(args));
      } catch (reason) {
        return Promise.reject(reason);
      }
    };
  }
  return {
    calls,
    /** The calls to one operation, in order. */
    to: (name: Operation) => calls.filter((call) => call.name === name),
    restore: () => originals.forEach((method, name) => (service[name] = method)),
  };
};

/** What the generated client throws for an HTTP error. */
export const refusal = (status: number, detail: string) =>
  new ApiError(
    { method: "POST", url: "/admin" },
    { url: "/admin", ok: false, status, statusText: String(status), body: { detail } },
    detail,
  );

/** One course, which is what `CourseSelect` offers. */
export const COURSES = { courses: [{ id: "K1", name: "Intro to Programming" }] };

/**
 * The panel as `PanelViewer` mounts it: with an `addHistory` in its context,
 * here one that records what it is given.
 */
export const mountPanel = (Panel: Component<any>) => {
  const root = document.body.appendChild(document.createElement("div"));
  const history: { title: string; content: unknown }[] = [];
  const add: AddHistory = (title, content) => history.push({ title, content });
  const panel = mount(Panel, {
    target: root,
    props: {},
    context: new Map([[addHistoryContextKey, add]]),
  });
  flushSync();
  return {
    root,
    history,
    /** The button whose text is `text`. */
    button: (text: string) =>
      [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!,
    /** The search box whose accessible name is `label`, or the `index`th. */
    combobox: (at: string | number) =>
      (typeof at === "string"
        ? root.querySelector(`[role="combobox"][aria-label="${at}"]`)
        : root.querySelectorAll('[role="combobox"]')[at]) as HTMLInputElement,
    /** The open list's option whose label is `label`. */
    option: (label: string) =>
      [...root.querySelectorAll('[role="option"]')].find(
        (li) => li.textContent?.trim() === label,
      ) as HTMLElement,
    cleanUp: () => {
      unmount(panel);
      root.remove();
    },
  };
};

/**
 * `GET /admin/release` as if every zone were UTC: the wall clock given,
 * read back as it was. Enough for a panel's preview; the real conversion is
 * the server's, and is tested there (`backend/routes/__tests__/release.py`).
 */
export const preview = ({ releaseLocal, timeZone }: { releaseLocal: string; timeZone: string }) => ({
  released_at: `${releaseLocal}:00+00:00`,
  time_zone: timeZone,
  release_local: releaseLocal,
});

/** An activity as `GET /admin/for_course` lists it, released as given. */
export const createListedActivity = (id: string, name: string, local = "2026-09-01T09:00", zone = "UTC") => ({
  id,
  name,
  available: true,
  slug: null,
  ...preview({ releaseLocal: local, timeZone: zone }),
});

/**
 * `POST /admin/tutor/instructions/preview` for an activity whose course says
 * nothing about teaching: the default first, then the activity's own file;
 * the course's, listed, is not there yet.
 */
export const INSTRUCTION_PREVIEW = {
  parts: [
    { path: null, text: "Give a hint before an answer, and keep it short." },
    { path: "/activity/TUTOR.md", text: "# Week 1\n\nTalk about loops.\n" },
  ],
  characters: 76,
  skipped_paths: ["/course/TUTOR.md"],
};

/** What `InstructionPreview` shows: each part's heading and length, the total, and what is not told. */
export const readInstructions = (root: Element) => {
  const text = (node: Element | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
  return {
    parts: [...root.querySelectorAll('[data-region="instruction-part"] summary')].map((summary) =>
      [...summary.children].map(text).join(" · "),
    ),
    characters: text(root.querySelector('[data-region="instruction-characters"]')),
    skipped: [...root.querySelectorAll('[data-region="instruction-skipped"] li')].map(text),
  };
};

/** The framed page saying, from inside `frame`, that its files changed (`lib/embedded.ts`). */
export const postFilesChangeFrom = (frame: HTMLIFrameElement) =>
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { type: "wsfs-aitutor:files-changed" },
      origin: window.location.origin,
      source: frame.contentWindow,
    }),
  );
