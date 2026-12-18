/**
 * What a workspace page opens, and what the server's answer says about how
 * to show it. `OpenWorkspace.svelte` does the opening; this is the part of
 * it that is only data.
 *
 * A page names a TARGET: a person's work in an activity (their own, or
 * `user`'s), or one of the file systems that go with it (`files`): the
 * activity's or the course's own files, or the tutor's notes. See
 * `backend/routes/filesystems.py`. Each is asked for by its own route, and
 * every answer has the same shape (`Opened`).
 */
import { request } from "$lib/api";
import {
  ApiError,
  type routes__workspace__endpoints__DefaultWorkspaceForActivity__Response,
  type routes__workspace__endpoints__DefaultWorkspaceForActivityOfUser__Response,
  type routes__workspace__files__OpenFiles__Response,
} from "$lib/client";
import type { WorkspaceAddOn } from "$lib/addons";
import type { Layout } from "$lib/workspace/Workspace.svelte";
import type { Changes } from "$lib/tutor/consent.svelte";
import type { Files } from "./sharing";

/** What a page opens. */
export type Target = {
  /** The activity, by its slug or its encoded id. Every target but a course's own files names one. */
  activity?: string;
  /**
   * The course, by its encoded id: for its own files without an activity
   * (`files: "course"`). With an activity, the activity's course is meant.
   */
  course?: string;
  /** The encoded id of the work's owner, when it is not the viewer's own. */
  user?: string;
  /** Which of the file systems that go with the work; none for the work itself. */
  files?: Files;
};

/** The server's answer for a target: the same shape, whichever route gave it. */
export type Opened =
  | routes__workspace__endpoints__DefaultWorkspaceForActivityOfUser__Response
  | routes__workspace__endpoints__DefaultWorkspaceForActivity__Response
  | routes__workspace__files__OpenFiles__Response;

/**
 * Asks the server for the workspace a target names, which makes it if it is
 * not there yet: a file system by its kind (`GET /workspace/files`),
 * somebody else's work (`GET /workspace/default/owner`), or the viewer's own
 * (`GET /workspace/default`). Rejects as the route refuses.
 */
export const load = ({ activity, course, user, files }: Target): Promise<Opened> =>
  files
    ? request("workspaceFiles", "query", { kind: files, activity, course, user })
    : user
      ? request("activityDefaultGetOwner", "query", { owner: user, slugOrActivityId: activity! })
      : request("activityDefaultGet", "query", { slugOrActivityId: activity! });

/** The whole workspace: what a layout is when none applies. */
const WHOLE: Layout = { kind: "full" };

/**
 * What the workspace pane is given, from the answer.
 *
 * THE MODEL AND ITS LEVELS STRAIGHT FROM THE ANSWER: the server is what
 * resolved the model, and it sent the levels that go with it. A client that
 * chose either would be in the business of pairing a model with levels it
 * cannot know. `?? undefined` because null is a decision rather than a gap:
 * the workspace then runs the server's own model, and no thinking control at
 * all.
 *
 * WHAT THE TUTOR MAY DO HERE, as the activity's and the course's tutor
 * settings say (`routes/tutor_settings.py`).
 *
 * THE LAYOUT IS FOR WORK. An activity's settings say what a STUDENT is shown
 * of their work (`layout` in `/activity/settings.json`): one file beside the
 * tutor, say, or the tutor alone. The activity's own files, the course's and
 * the tutor's notes are opened to read and change them, so they are shown
 * whole, whatever students are shown.
 */
export const shown = (
  target: Pick<Target, "files">,
  opened: Pick<Opened, "model" | "thinking" | "tutor_changes" | "layout" | "layout_file"> & {
    readonly?: boolean | null;
  },
): {
  readonly: boolean;
  tutorModel: string | undefined;
  tutorThinking: string[] | undefined;
  tutorChanges: Changes | undefined;
  layout: Layout;
} => ({
  readonly: opened.readonly ?? false,
  tutorModel: opened.model ?? undefined,
  tutorThinking: opened.thinking ?? undefined,
  tutorChanges: opened.tutor_changes ?? undefined,
  layout: target.files ? WHOLE : { kind: opened.layout ?? "full", file: opened.layout_file },
});

/**
 * Opens `path` as the workspace opens, as a click in the tree would, once
 * the file is there: a workspace's files arrive a moment after it does.
 * Through the add-ons' handle (`WorkspaceHandle.open`, which waits for the
 * file), so the workspace itself has nothing to learn. A path that never
 * turns up is left alone.
 */
export const openedAtStart = (path: string): WorkspaceAddOn => ({
  attach: (workspace) => {
    void workspace.open(path).catch(() => undefined);
    return () => {};
  },
});

/** Why something failed, as a person reads it: the server's own words when it gave some. */
export const said = (reason: unknown): string =>
  reason instanceof ApiError && typeof reason.body?.detail === "string"
    ? reason.body.detail
    : reason instanceof Error
      ? reason.message
      : String(reason);

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace shown {
  /** a person's work is shown as the activity's settings say: here, one file beside the tutor */
  export type WorkInItsLayout = Expect<
    Invoke<
      typeof shown,
      [
        target: {},
        opened: {
          model: "a-model";
          thinking: ["low", "high"];
          tutor_changes: "offer";
          layout: "file_and_chat";
          layout_file: "main.py";
        },
      ]
    >,
    "=",
    {
      readonly: false;
      tutorModel: "a-model";
      tutorThinking: ["low", "high"];
      tutorChanges: "offer";
      layout: { kind: "file_and_chat"; file: "main.py" };
    }
  >;
  /** an activity's own files are shown whole, whatever students are shown, and read-only when the answer says so */
  export type FilesWhole = Expect<
    Invoke<
      typeof shown,
      [
        target: { files: "activity" },
        opened: {
          model: "a-model";
          thinking: ["low"];
          tutor_changes: "never";
          layout: "chat";
          layout_file: null;
          readonly: true;
        },
      ]
    >,
    "=",
    {
      readonly: true;
      tutorModel: "a-model";
      tutorThinking: ["low"];
      tutorChanges: "never";
      layout: { kind: "full" };
    }
  >;
}
