/**
 * Who can reach a workspace, and how you say so in a URL.
 *
 * The three calls behind the two buttons in the header, plus the one piece of
 * knowledge they share: what a link to somebody's workspace looks like.
 */
import { request } from "$lib/api";
import type { Workspace } from "$lib/client";

/**
 * The file systems that are not somebody's work, by the name a link gives
 * them (`&files=`): the course's and the activity's own files, the tutor's
 * notes beside the work, and what every tutor keeps across the course. See
 * `backend/routes/filesystems.py`.
 */
export const FILES = ["activity", "course", "tutor", "memory"] as const;

export type Files = (typeof FILES)[number];

/** A link's `files`, if it names one of `FILES`; anything else is no files. */
export const filesNamed = (value: string | null | undefined): Files | undefined =>
  FILES.find((kind) => kind === value);

/**
 * A link to one workspace.
 *
 * `user` is the OWNER's encoded id, and leaving it off is what makes the link
 * mean "mine" -- the route reads its absence as the owner arriving, which is
 * the same rule the Share button is shown by. So a subscription to a
 * workspace you happen to own drops it too, rather than sending you the long
 * way round to your own files.
 *
 * `files` makes it a link to the activity's file systems instead of its
 * work: the activity's or the course's own files, or the tutor's notes on
 * `user` (on you, without one).
 */
export const workspaceUrl = ({
  activity,
  user,
  files,
}: {
  activity: string;
  user?: string;
  files?: Files;
}): string => {
  const url = new URL("/app/", window.location.origin);
  url.searchParams.set("activity", activity);
  if (user) url.searchParams.set("user", user);
  if (files) url.searchParams.set("files", files);
  return `${url.pathname}${url.search}`;
};

/**
 * One workspace somebody has been shared.
 *
 * The generated name for this is `Workspace`, which in a file about
 * workspaces says nothing; it is an ENTRY IN THE SUBSCRIPTION LIST and never
 * anything else, so it is spelled that way here.
 */
export type Subscribed = Workspace;

/** Grouped by course name, which is the order they are drawn in. */
export type SubscribedByCourse = Record<string, Subscribed[]>;

/** Every workspace this user is subscribed to, keyed by course. */
export const subscribedWorkspaces = async (): Promise<SubscribedByCourse> =>
  (await request("workspaceSubscribed", "query", {})).byCourse ?? {};

/** Makes this workspace reachable by anyone holding its link. */
export const shareWorkspace = (workspaceId: string) =>
  request("workspaceShare", "body", { workspace_id: workspaceId });

/** Whether everybody who is NOT the owner sees it without being able to write. */
export const setWorkspaceReadonly = (workspaceId: string, readonly: boolean) =>
  request("workspaceSetReadonly", "body", {
    workspace_id: workspaceId,
    readonly,
  });

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace workspaceUrl {
  /** a link is built from the activity and the owner */
  export type Owned = Expect<
    Invoke<typeof workspaceUrl, [{ activity: "inclass-week-1"; user: "ENCODED" }]>,
    "=",
    "/app/?activity=inclass-week-1&user=ENCODED"
  >;

  /** no owner named is what a link to your OWN workspace looks like */
  export type Mine = Expect<
    Invoke<typeof workspaceUrl, [{ activity: "inclass-week-1" }]>,
    "=",
    "/app/?activity=inclass-week-1"
  >;

  /** an empty owner is no owner, rather than `&user=` */
  export type EmptyOwner = Expect<
    Invoke<typeof workspaceUrl, [{ activity: "lab 2"; user: "" }]>,
    "=",
    "/app/?activity=lab+2"
  >;

  /** files of an activity, and the tutor's notes on somebody, are links too */
  export type Files = Expect<
    Invoke<typeof workspaceUrl, [{ activity: "lab-2"; user: "ENCODED"; files: "tutor" }]>,
    "=",
    "/app/?activity=lab-2&user=ENCODED&files=tutor"
  >;
}

declare namespace filesNamed {
  export type Named = Table<
    typeof filesNamed,
    [
      [["course"], "course"],
      [["memory"], "memory"],
      [["work"], undefined],
      [[null], undefined],
      [[""], undefined],
    ]
  >;
}
