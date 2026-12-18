/**
 * Who can reach a workspace, and how you say so in a URL.
 *
 * The calls behind the two buttons in the header, plus the one piece of
 * knowledge they share: what a link to somebody's workspace looks like.
 *
 * TWO KINDS OF LINK. The ordinary one (`workspaceUrl`) opens a shared
 * workspace to people in its course. A GUEST LINK (`guestUrl`) opens it to
 * anybody holding it, account or none, where the activity allows guest
 * links: see `backend/routes/workspace/guest_links.py`.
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
 * A guest link: the page that opens one, with its secret after the `#`.
 *
 * IN THE FRAGMENT, not the query, because a fragment never leaves the
 * browser: no server's access log, and no `Referer` to another site, ever
 * holds the secret. The page reads it and posts it.
 */
export const guestUrl = (secret: string): string => `/app/guest/#${secret}`;

/** The secret in a guest link's fragment, if it has one. */
export const guestSecret = (hash: string): string | undefined =>
  hash.replace(/^#/, "") || undefined;

/**
 * One workspace somebody has been shared.
 *
 * The generated name for this is `Workspace`, which in a file about
 * workspaces says nothing; it is an ENTRY IN THE SUBSCRIPTION LIST and never
 * anything else, so it is spelled that way here.
 */
export type Subscription = Workspace;

/** Grouped by course name, which is the order they are drawn in. */
export type SubscriptionsByCourse = Record<string, Subscription[]>;

/** Every workspace this user is subscribed to, keyed by course. */
export const subscribedWorkspaces = async (): Promise<SubscriptionsByCourse> =>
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

/** Whether the owner may make a guest link here, and whether one is live. */
export const guestLinkStanding = (workspaceId: string) =>
  request("workspaceGuestLinkGet", "query", { workspaceId });

/**
 * A new guest link, replacing any there was. The secret is shown this once:
 * the server keeps only its hash.
 */
export const makeGuestLink = async (workspaceId: string): Promise<string> =>
  guestUrl(
    (await request("workspaceGuestLinkMake", "body", { workspace_id: workspaceId }))
      .secret,
  );

/** Turns the guest link off, and puts out everybody who came in by one. */
export const revokeGuestLink = (workspaceId: string) =>
  request("workspaceGuestLinkRevoke", "query", { workspaceId });

/**
 * Opens a guest link: as whoever is signed in, else as a new guest, whom the
 * answer's cookie signs in. Says where to land.
 */
export const redeemGuestLink = (secret: string) =>
  request("workspaceGuestLinkRedeem", "body", { secret });

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace workspaceUrl {
  /** a link is built from the activity and the owner */
  export type OwnerLink = Expect<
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

declare namespace guestUrl {
  /** the secret rides in the fragment, which the browser never sends */
  export type Fragment = Expect<
    Invoke<typeof guestUrl, ["s3cr3t-_x"]>,
    "=",
    "/app/guest/#s3cr3t-_x"
  >;
}

declare namespace guestSecret {
  export type Read = Table<
    typeof guestSecret,
    [
      [["#s3cr3t-_x"], "s3cr3t-_x"],
      [["s3cr3t-_x"], "s3cr3t-_x"],
      [["#"], undefined],
      [[""], undefined],
    ]
  >;
}

declare namespace filesNamed {
  export type Kinds = Table<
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
