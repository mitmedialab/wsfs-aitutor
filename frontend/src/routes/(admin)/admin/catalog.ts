/**
 * Every admin panel: what it is called, what it does, and the heading it is
 * listed under, as a person reads them.
 *
 * KEYED BY COMPONENT NAME, which is also what `?panel=` takes
 * (`/admin/?panel=ActivityFiles`), so links written before the panels had
 * titles keep working. `offered.ts` decides which of them a person sees.
 * A panel retired since is opened by the one that does its job now
 * (`RETIRED`).
 *
 * An activity is one piece of coursework, with its own workspace per student.
 * Its settings, and a course's, are files (`settings.json`), which the
 * "settings and files" panels show as the workspace does.
 */
import type { Component } from "svelte";
import ActivityBlock from "./panels/ActivityBlock.svelte";
import ActivityFiles from "./panels/ActivityFiles.svelte";
import AgentTokens from "./panels/AgentTokens.svelte";
import AssociateActivityToActivity from "./panels/AssociateActivityToActivity.svelte";
import BatchActivityBlock from "./panels/BatchActivityBlock.svelte";
import BatchCreateEnrollUsers from "./panels/BatchCreateEnrollUsers.svelte";
import CloneActivity from "./panels/CloneActivity.svelte";
import CourseConnectionGraph from "./panels/CourseConnectionGraph.svelte";
import CourseFiles from "./panels/CourseFiles.svelte";
import CreateActivity from "./panels/CreateActivity.svelte";
import CreateCourse from "./panels/CreateCourse.svelte";
import CreateUser from "./panels/CreateUser.svelte";
import EncodeDecode from "./panels/EncodeDecode.svelte";
import EnrollUser from "./panels/EnrollUser.svelte";
import GetActivityAssociations from "./panels/GetActivityAssociations.svelte";
import GetCourses from "./panels/GetCourses.svelte";
import LtiSetup from "./panels/LtiSetup.svelte";

/** The headings panels are listed under, in the order they are listed. */
export const GROUPS = [
  "Activities",
  "Who may open what",
  "Linked activities",
  "Courses and people",
  "Platform",
] as const;

export type Group = (typeof GROUPS)[number];

/** One panel, as the admin page lists it. */
export type Panel = {
  /** What it is called in the list and above it. */
  title: string;
  /** One sentence: what it does. */
  about: string;
  group: Group;
  component: Component<any, any, string>;
};

/** Every panel, in the order each group lists them. */
export const PANELS = {
  ActivityFiles: {
    title: "Activity settings and files",
    about:
      "An activity's own files, as the workspace shows them, with its settings open first (name, link, when it opens, starter files, layout, the tutor) and what the tutor is told about teaching beside them.",
    group: "Activities",
    component: ActivityFiles,
  },
  CreateActivity: {
    title: "New activity",
    about:
      "Make an activity in a course: its name, and when it opens to students (a date, a time and a time zone).",
    group: "Activities",
    component: CreateActivity,
  },
  CloneActivity: {
    title: "Copy an activity",
    about:
      "Copy an activity's settings and starter files under a new name, into its own course or another, opening when you say.",
    group: "Activities",
    component: CloneActivity,
  },
  BatchActivityBlock: {
    title: "Block people",
    about: "Block, or unblock, a list of people from an activity, by email.",
    group: "Who may open what",
    component: BatchActivityBlock,
  },
  ActivityBlock: {
    title: "Block one person or role",
    about: "Block, or unblock, one person (by encoded id) or one role from an activity.",
    group: "Who may open what",
    component: ActivityBlock,
  },
  AssociateActivityToActivity: {
    title: "Link two activities",
    about: "Mark one activity of a course as supporting another.",
    group: "Linked activities",
    component: AssociateActivityToActivity,
  },
  GetActivityAssociations: {
    title: "An activity's links",
    about: "List the activities linked to one.",
    group: "Linked activities",
    component: GetActivityAssociations,
  },
  CourseConnectionGraph: {
    title: "Graph of links",
    about: "Draw an activity's links, followed out as far as you choose.",
    group: "Linked activities",
    component: CourseConnectionGraph,
  },
  CourseFiles: {
    title: "Course settings and files",
    about:
      "A course's own files, as the workspace shows them, with its settings open first (its name, and the tutor's across the course) and what the tutor is told about teaching beside them.",
    group: "Courses and people",
    component: CourseFiles,
  },
  GetCourses: {
    title: "Your courses",
    about: "List the courses you may administer.",
    group: "Courses and people",
    component: GetCourses,
  },
  BatchCreateEnrollUsers: {
    title: "Add people to a course",
    about:
      "Make an account for each email in a list, and enroll each in a course with a role. Existing accounts are enrolled as they are.",
    group: "Courses and people",
    component: BatchCreateEnrollUsers,
  },
  EnrollUser: {
    title: "Enroll one person",
    about: "Enroll one account (by encoded id) in a course, or change their role there.",
    group: "Courses and people",
    component: EnrollUser,
  },
  CreateCourse: {
    title: "New course",
    about: "Make a course.",
    group: "Courses and people",
    component: CreateCourse,
  },
  CreateUser: {
    title: "Account and platform admin",
    about: "Make an account for an email, or find it, and say whether it is a platform admin.",
    group: "Courses and people",
    component: CreateUser,
  },
  LtiSetup: {
    title: "Learning platforms (LTI)",
    about: "Connect a learning platform over LTI 1.3, and tie its courses to courses here.",
    group: "Platform",
    component: LtiSetup,
  },
  AgentTokens: {
    title: "Agent tokens",
    about: "Issue, list and revoke the tokens AI agents sign in with.",
    group: "Platform",
    component: AgentTokens,
  },
  EncodeDecode: {
    title: "Encode or decode an id",
    about: "Turn a UUID into the short id the app and its links use, or back.",
    group: "Platform",
    component: EncodeDecode,
  },
} satisfies Record<string, Panel>;

export type PanelName = keyof typeof PANELS;

/**
 * Panels that are gone, by the panel that does their job now, so a link to
 * one still opens something. Each set what is now in an activity's or a
 * course's `settings.json`, or its starter files, which are files beside it.
 * "Set up an activity" made one and set it up; making one is "New activity",
 * and setting it up the activity's settings and files.
 */
export const RETIRED = {
  ActivitySetup: "CreateActivity",
  StarterFiles: "ActivityFiles",
  UpdateActivityDetails: "ActivityFiles",
  ActivitySlug: "ActivityFiles",
  UpdateWorkspaceConfig: "ActivityFiles",
  CourseTutorSettings: "CourseFiles",
} as const satisfies Record<string, PanelName>;

/** The panel `?panel=` names: a retired one's successor, any other name as it is. */
export const panelNamed = (name: string | null): string | null =>
  name !== null && Object.hasOwn(RETIRED, name) ? RETIRED[name as keyof typeof RETIRED] : name;

/**
 * The panels named, under their headings, in the order given; a heading with
 * none of them is left out.
 */
export const grouped = (names: readonly PanelName[]): { group: Group; names: PanelName[] }[] =>
  GROUPS.map((group) => ({ group, names: names.filter((name) => PANELS[name].group === group) })).filter(
    ({ names }) => names.length > 0,
  );

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace grouped {
  /** each heading lists the panels given, in the order given; a heading with none is left out */
  export type ByHeading = Expect<
    Invoke<typeof grouped, [names: ["EncodeDecode", "ActivityFiles", "CreateActivity", "CourseFiles"]]>,
    "=",
    [
      { group: "Activities"; names: ["ActivityFiles", "CreateActivity"] },
      { group: "Courses and people"; names: ["CourseFiles"] },
      { group: "Platform"; names: ["EncodeDecode"] },
    ]
  >;
}

declare namespace panelNamed {
  /** a retired panel's link opens the one that does its job now */
  export type Retired = Expect<Invoke<typeof panelNamed, ["StarterFiles"]>, "=", "ActivityFiles">;
  /** the course's tutor settings are the course's settings file */
  export type CourseTutor = Expect<Invoke<typeof panelNamed, ["CourseTutorSettings"]>, "=", "CourseFiles">;
  /** making and setting up an activity starts with making it */
  export type Setup = Expect<Invoke<typeof panelNamed, ["ActivitySetup"]>, "=", "CreateActivity">;
  /** any other name is as it was, whether there is such a panel or not */
  export type Others = Expect<Invoke<typeof panelNamed, ["CloneActivity"]>, "=", "CloneActivity">;
  /** a name that is nobody's, too: the page shows no panel for it */
  export type Unknown = Expect<Invoke<typeof panelNamed, ["toString"]>, "=", "toString">;
  /** no name, no panel */
  export type None = Expect<Invoke<typeof panelNamed, [null]>, "=", null>;
}
