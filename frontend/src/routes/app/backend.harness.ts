/**
 * The backend, replaced where the generated client sits -- for the test
 * snippets of `ShareWorkspace.svelte`, `SubscribedWorkspaces.svelte` and
 * `OpenFromCoursePage.svelte`.
 * Imported by them as a type only, so it never reaches a build.
 *
 * `DefaultService` is a class of static methods and `request` reaches them by
 * name, so swapping them here is enough to put a whole panel under test
 * without a server, a session, or a workspace -- and it records what was asked
 * for, which is half of what these tests are checking.
 *
 * ONE SHARED CLIENT. Every test stubs it afresh before it mounts anything, so
 * whatever the last one narrowed it to is never what the next one sees.
 */
import { DefaultService, type ActivityEntry } from "$lib/client";

export { sleep, needsRealLayout } from "$lib/harness";

export type Call = { name: string; body?: unknown };

type OwnerEntry = {
  owner_email: string;
  is_owner: boolean;
  owner_encoded_id: string;
  activity_slug: string;
};

const ada = (slug: string): OwnerEntry => ({
  owner_email: "ada@example.edu",
  is_owner: false,
  owner_encoded_id: "OWNER-ADA",
  activity_slug: slug,
});

/** Two courses, three owners (one of them you), four sittings. */
export const TWO_COURSES: Record<string, OwnerEntry[]> = {
  "Intro to Programming Fall 2026": [
    ada("inclass-week-1"),
    ada("lab-2"),
    {
      owner_email: "you@example.edu",
      is_owner: true,
      owner_encoded_id: "OWNER-YOU",
      activity_slug: "inclass-week-1",
    },
  ],
  "Linear Algebra Fall 2026": [
    {
      owner_email: "grace@example.edu",
      is_owner: false,
      owner_encoded_id: "OWNER-GRACE",
      activity_slug: "lab-3",
    },
  ],
};

/**
 * The shape the old design left behind: one owner, one activity, more
 * than one workspace. Keyed on owner-and-event alone these collide, and Svelte
 * throws on the duplicate rather than drawing the second.
 */
export const DUPLICATES: Record<string, OwnerEntry[]> = {
  "Intro to Programming Fall 2026": [ada("inclass-week-1"), ada("inclass-week-1")],
};

/** Six courses of six: more than a popover holds. */
export const MANY: Record<string, OwnerEntry[]> = Object.fromEntries(
  Array.from({ length: 6 }, (_, course) => [
    `Course ${course}`,
    Array.from({ length: 6 }, (_, at) => ({
      owner_email: `person${at}@example.edu`,
      is_owner: false,
      owner_encoded_id: `OWNER-${course}-${at}`,
      activity_slug: `week-${at}`,
    })),
  ]),
);

/**
 * Stubs the calls and returns the list they record into.
 *
 * `subscriptions` is what the subscription list answers; `isShareRefused` makes the
 * share call fail, for the half of each feature that is the failure;
 * `guestLink` is where the guest link stands. Each guest link made has the
 * secret `SECRET-<n>`.
 */
export const stub = ({
  subscriptions = TWO_COURSES,
  isShareRefused = false,
  guestLink = { allowed: false, exists: false },
}: {
  subscriptions?: Record<string, OwnerEntry[]>;
  isShareRefused?: boolean;
  guestLink?: { allowed: boolean; exists: boolean };
} = {}) => {
  const calls: Call[] = [];
  let secrets = 0;
  DefaultService.workspaceGuestLinkGet = (() => {
    calls.push({ name: "guest-link" });
    return Promise.resolve(guestLink);
  }) as never;
  DefaultService.workspaceGuestLinkMake = (({ requestBody }: { requestBody: unknown }) => {
    calls.push({ name: "make-guest-link", body: requestBody });
    return Promise.resolve({ secret: `SECRET-${++secrets}` });
  }) as never;
  DefaultService.workspaceGuestLinkRevoke = (() => {
    calls.push({ name: "revoke-guest-link" });
    return Promise.resolve(undefined);
  }) as never;
  DefaultService.workspaceShare = (({ requestBody }: { requestBody: unknown }) => {
    calls.push({ name: "share", body: requestBody });
    return isShareRefused ? Promise.reject(new Error("nope")) : Promise.resolve(undefined);
  }) as never;
  DefaultService.workspaceSetReadonly = (({ requestBody }: { requestBody: unknown }) => {
    calls.push({ name: "set-readonly", body: requestBody });
    return Promise.resolve({});
  }) as never;
  DefaultService.workspaceSubscribed = (() => {
    calls.push({ name: "subscribed" });
    return Promise.resolve({ byCourse: subscriptions });
  }) as never;
  return calls;
};

export const clickable = (panel: HTMLElement, label: string): HTMLElement => {
  const match = [...panel.querySelectorAll<HTMLElement>("button")].find(
    (button) =>
      button.getAttribute("aria-label") === label ||
      (button.textContent ?? "").trim() === label,
  );
  if (!match) throw new Error(`no control named "${label}"`);
  return match;
};

/**
 * The popover, wherever the browser put it.
 *
 * It is portaled out of the panel and into the top layer, so a query rooted
 * at the snippet's element finds nothing -- and a test that asserted `null`
 * there would pass for the wrong reason.
 */
export const surface = (region: string): HTMLElement | null =>
  document.querySelector(`[data-region="${region}"]`);

export const textIn = (region: string): string =>
  (surface(region)?.textContent ?? "").replace(/\s+/g, " ").trim();

export const text = (node: Element) =>
  (node.textContent ?? "").replace(/\s+/g, " ").trim();

type ListedCourse = {
  id: string;
  name: string;
  role: "student" | "assistant" | "instructor";
  administers: boolean;
  activities: ActivityEntry[];
};

/** An activity as `GET /activity/all` lists it, released at `releasedAt` (with its zone's offset). */
const activity = (
  id: string,
  name: string,
  releasedAt: string,
  timeZone: string,
  available: boolean,
  slug: string | null,
): ActivityEntry => ({
  id,
  name,
  released_at: releasedAt,
  time_zone: timeZone,
  release_local: releasedAt.slice(0, 16),
  available,
  slug,
});

/**
 * Somebody who is a student in two courses, one with no activities yet, and
 * teaches a third: what `OpenFromCoursePage` lists.
 */
export const ENROLLED_COURSES: ListedCourse[] = [
  {
    id: "COURSE-A",
    name: "Intro to Programming",
    role: "student",
    administers: false,
    activities: [
      activity("EV-1", "Week 1: Hello", "2026-09-01T09:00:00+00:00", "UTC", true, "week-1"),
      activity("EV-2", "Week 2: Loops", "2099-09-08T09:00:00-04:00", "America/New_York", false, "week-2"),
    ],
  },
  {
    id: "COURSE-A2",
    name: "Data Science",
    role: "student",
    administers: false,
    activities: [],
  },
  {
    id: "COURSE-B",
    name: "Linear Algebra",
    role: "instructor",
    administers: true,
    activities: [
      activity("EV-3", "Lab 1", "2099-09-02T09:00:00+00:00", "UTC", true, null),
    ],
  },
];

/**
 * Stubs `GET /activity/all`: answers `courses`, or fails when `courses`
 * is `"fail"`. Returns how many times it was asked.
 */
export const stubCourses = (courses: ListedCourse[] | "fail" = ENROLLED_COURSES) => {
  const requests = { count: 0 };
  DefaultService.activitiesAll = (() => {
    requests.count++;
    return courses === "fail" ? Promise.reject(new Error("nope")) : Promise.resolve({ courses });
  }) as never;
  return requests;
};
