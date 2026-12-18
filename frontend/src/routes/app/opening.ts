/**
 * What a workspace page opens, and what the server's answer says about how
 * to show it. `OpenWorkspace.svelte` does the opening; this is the part of
 * it that is only data.
 *
 * A page names a TARGET: a person's work in an activity (their own, or
 * `user`'s), or one of the file systems that go with it (`files`): the
 * activity's or the course's own files, or the tutor's notes. See
 * `backend/routes/filesystems.py`. Each is asked for by its own route, and
 * every answer has the same shape (`OpenResponse`).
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
import type { ChatText } from "$lib/tutor/Assistant.svelte";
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
export type OpenResponse =
  | routes__workspace__endpoints__DefaultWorkspaceForActivityOfUser__Response
  | routes__workspace__endpoints__DefaultWorkspaceForActivity__Response
  | routes__workspace__files__OpenFiles__Response;

/**
 * Asks the server for the workspace a target names, which makes it if it is
 * not there yet: a file system by its kind (`GET /workspace/files`),
 * somebody else's work (`GET /workspace/default/owner`), or the viewer's own
 * (`GET /workspace/default`). Rejects as the route refuses.
 */
export const load = ({ activity, course, user, files }: Target): Promise<OpenResponse> =>
  files
    ? request("workspaceFiles", "query", { kind: files, activity, course, user })
    : user
      ? request("activityDefaultGetOwner", "query", { owner: user, slugOrActivityId: activity! })
      : request("activityDefaultGet", "query", { slugOrActivityId: activity! });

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
 * WHETHER THERE IS A TUTOR AT ALL, as the server says (`tutor`): the course's
 * own people have one, and somebody a guest link let in from outside the
 * course has none, so their page draws no chat. Not worked out here from who
 * the person seems to be: the server is the one that answers questions, and
 * the one that says whom it answers.
 *
 * WHAT THE CHAT SAYS before the first question: the settings' words
 * (`chat_title` and the rest under `tutor` in `settings.json`), resolved by
 * the server.
 *
 * THE LAYOUT IS FOR WORK, and the server is what says so. An activity's
 * settings say what a STUDENT is shown of their work (`layout` in
 * `/activity/settings.json`): one file beside the tutor, say, or the tutor
 * alone. The activity's own files, the course's and the tutor's notes are
 * opened to read and change them, so the server answers `full` for those
 * (`tutor_settings`), and the tutor asked there is not limited either. For
 * somebody with no tutor it answers the layout without one: `full` for the
 * tutor alone, and `file`, the one file alone, for one file beside it.
 * Drawn as answered, like the rest: a page that decided it too would be a
 * second rule to keep in step.
 */
export const readPaneSettings = (
  response: Pick<
    OpenResponse,
    | "tutor"
    | "model"
    | "thinking_levels"
    | "tutor_changes"
    | "chat_title"
    | "chat_description"
    | "chat_placeholder"
    | "layout"
    | "layout_file"
  > & {
    readonly?: boolean | null;
  },
): {
  readonly: boolean;
  tutor: boolean;
  tutorModel: string | undefined;
  tutorThinking: string[] | undefined;
  tutorChanges: Changes | undefined;
  chat: ChatText;
  layout: Layout;
} => ({
  readonly: response.readonly ?? false,
  tutor: response.tutor,
  tutorModel: response.model ?? undefined,
  tutorThinking: response.thinking_levels ?? undefined,
  tutorChanges: response.tutor_changes ?? undefined,
  chat: { title: response.chat_title, description: response.chat_description, placeholder: response.chat_placeholder },
  layout: { kind: response.layout ?? "full", file: response.layout_file },
});

/**
 * Opens `path` as the workspace opens, as a click in the tree would, once
 * the file is there: a workspace's files arrive a moment after it does.
 * Through the add-ons' handle (`WorkspaceHandle.open`, which waits for the
 * file), so the workspace itself has nothing to learn. A path that never
 * turns up is left alone.
 */
export const openAtStart = (path: string): WorkspaceAddOn => ({
  attach: (workspace) => {
    void workspace.open(path).catch(() => undefined);
    return () => {};
  },
});

/** Why something failed, as a person reads it: the server's own words when it gave some. */
export const describeFailure = (reason: unknown): string =>
  reason instanceof ApiError && typeof reason.body?.detail === "string"
    ? reason.body.detail
    : reason instanceof Error
      ? reason.message
      : String(reason);

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace readPaneSettings {
  /** a person's work is shown as the activity's settings say: here, one file beside the tutor, which says what the settings say */
  export type WorkInItsLayout = Expect<
    Invoke<
      typeof readPaneSettings,
      [
        response: {
          tutor: true;
          model: "a-model";
          thinking_levels: ["low", "high"];
          tutor_changes: "offer";
          chat_title: "Ask Ada";
          chat_description: "She reads main.py.";
          chat_placeholder: "Type here";
          layout: "file_and_chat";
          layout_file: "main.py";
        },
      ]
    >,
    "=",
    {
      readonly: false;
      tutor: true;
      tutorModel: "a-model";
      tutorThinking: ["low", "high"];
      tutorChanges: "offer";
      chat: { title: "Ask Ada"; description: "She reads main.py."; placeholder: "Type here" };
      layout: { kind: "file_and_chat"; file: "main.py" };
    }
  >;
  /** an activity's own files, which the server answers `full` for, are shown whole, and read-only when the answer says so */
  export type FilesWhole = Expect<
    Invoke<
      typeof readPaneSettings,
      [
        response: {
          tutor: true;
          model: "a-model";
          thinking_levels: ["low"];
          tutor_changes: "never";
          chat_title: "Ask the tutor";
          chat_description: "It can read your files in this activity.";
          chat_placeholder: "Ask a question…";
          layout: "full";
          layout_file: null;
          readonly: true;
        },
      ]
    >,
    "=",
    {
      readonly: true;
      tutor: true;
      tutorModel: "a-model";
      tutorThinking: ["low"];
      tutorChanges: "never";
      chat: {
        title: "Ask the tutor";
        description: "It can read your files in this activity.";
        placeholder: "Ask a question…";
      };
      layout: { kind: "full"; file: null };
    }
  >;
  /** somebody the tutor does not answer has none, and the one file the layout shows, alone, as the server answered */
  export type NoTutor = Expect<
    Invoke<
      typeof readPaneSettings,
      [
        response: {
          tutor: false;
          model: "a-model";
          thinking_levels: [];
          tutor_changes: "offer_or_apply";
          chat_title: "Ask the tutor";
          chat_description: "It can read your files in this activity.";
          chat_placeholder: "Ask a question…";
          layout: "file";
          layout_file: "main.py";
        },
      ]
    >,
    "=",
    {
      readonly: false;
      tutor: false;
      tutorModel: "a-model";
      tutorThinking: [];
      tutorChanges: "offer_or_apply";
      chat: {
        title: "Ask the tutor";
        description: "It can read your files in this activity.";
        placeholder: "Ask a question…";
      };
      layout: { kind: "file"; file: "main.py" };
    }
  >;
}
