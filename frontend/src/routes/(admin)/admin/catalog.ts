/**
 * Every admin panel: what it is called, what it does, and the heading it is
 * listed under, as a person reads them.
 *
 * KEYED BY COMPONENT NAME, which is also what `?panel=` takes
 * (`/admin/?panel=StarterFiles`), so links written before the panels had
 * titles keep working. `offered.ts` decides which of them a person sees.
 *
 * "Activity" is what the panels' API calls a course event: one piece of
 * coursework, with its own workspace per student.
 */
import type { Component } from "svelte";
import AgentTokens from "./panels/AgentTokens.svelte";
import AssociateCourseEventToCourseEvent from "./panels/AssociateCourseEventToCourseEvent.svelte";
import BatchCourseEventBlock from "./panels/BatchCourseEventBlock.svelte";
import BatchCreateEnrollUsers from "./panels/BatchCreateEnrollUsers.svelte";
import CloneCourseEvent from "./panels/CloneCourseEvent.svelte";
import CourseConnectionGraph from "./panels/CourseConnectionGraph.svelte";
import CourseEventBlock from "./panels/CourseEventBlock.svelte";
import CourseEventSetup from "./panels/CourseEventSetup.svelte";
import CourseEventSlug from "./panels/CourseEventSlug.svelte";
import CourseTutorSettings from "./panels/CourseTutorSettings.svelte";
import CreateCourse from "./panels/CreateCourse.svelte";
import CreateCourseEvent from "./panels/CreateCourseEvent.svelte";
import CreateUser from "./panels/CreateUser.svelte";
import EncodeDecode from "./panels/EncodeDecode.svelte";
import EnrollUser from "./panels/EnrollUser.svelte";
import GetCourseEventAssociations from "./panels/GetCourseEventAssociations.svelte";
import GetCourses from "./panels/GetCourses.svelte";
import LtiSetup from "./panels/LtiSetup.svelte";
import StarterFiles from "./panels/StarterFiles.svelte";
import UpdateCourseEventDescription from "./panels/UpdateCourseEventDescription.svelte";
import UpdateCourseEventDetails from "./panels/UpdateCourseEventDetails.svelte";
import UpdateWorkspaceConfig from "./panels/UpdateWorkspaceConfig.svelte";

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
  CourseEventSetup: {
    title: "Set up an activity",
    about:
      "Create an activity, or pick one, and set when it opens to students, its link, the tutor's instructions and its starter files, in one place.",
    group: "Activities",
    component: CourseEventSetup,
  },
  CreateCourseEvent: {
    title: "New activity",
    about:
      "Make an activity in a course: its name, the tutor's instructions, and when it opens to students (a date, a time and a time zone).",
    group: "Activities",
    component: CreateCourseEvent,
  },
  CloneCourseEvent: {
    title: "Copy an activity",
    about:
      "Copy an activity's description, settings and starter files under a new name, into its own course or another, opening when you say.",
    group: "Activities",
    component: CloneCourseEvent,
  },
  StarterFiles: {
    title: "Starter files",
    about: "Edit the files each workspace in an activity is given.",
    group: "Activities",
    component: StarterFiles,
  },
  UpdateCourseEventDescription: {
    title: "Activity description",
    about:
      "Edit an activity's description, which the tutor follows as the activity's instructions when it has no /activity/TUTOR.md.",
    group: "Activities",
    component: UpdateCourseEventDescription,
  },
  UpdateCourseEventDetails: {
    title: "Activity details",
    about:
      "Rename an activity, edit its description, change when it opens to students, and choose whether students may open each other's workspaces.",
    group: "Activities",
    component: UpdateCourseEventDetails,
  },
  CourseEventSlug: {
    title: "Activity link",
    about: "See or set the name in an activity's link: the activity= in /app/?activity=….",
    group: "Activities",
    component: CourseEventSlug,
  },
  UpdateWorkspaceConfig: {
    title: "Workspace settings",
    about:
      "Settings for an activity's workspaces: whether the tutor answers, and how it behaves there, over the course's.",
    group: "Activities",
    component: UpdateWorkspaceConfig,
  },
  BatchCourseEventBlock: {
    title: "Block people",
    about: "Block, or unblock, a list of people from an activity, by email.",
    group: "Who may open what",
    component: BatchCourseEventBlock,
  },
  CourseEventBlock: {
    title: "Block one person or role",
    about: "Block, or unblock, one person (by encoded id) or one role from an activity.",
    group: "Who may open what",
    component: CourseEventBlock,
  },
  AssociateCourseEventToCourseEvent: {
    title: "Link two activities",
    about: "Mark one activity of a course as supporting another.",
    group: "Linked activities",
    component: AssociateCourseEventToCourseEvent,
  },
  GetCourseEventAssociations: {
    title: "An activity's links",
    about: "List the activities linked to one.",
    group: "Linked activities",
    component: GetCourseEventAssociations,
  },
  CourseConnectionGraph: {
    title: "Graph of links",
    about: "Draw an activity's links, followed out as far as you choose.",
    group: "Linked activities",
    component: CourseConnectionGraph,
  },
  CourseTutorSettings: {
    title: "Course tutor settings",
    about:
      "How the tutor behaves across a course: whether it may change students' work, keeps notes and runs code, and which model answers.",
    group: "Courses and people",
    component: CourseTutorSettings,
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
    Invoke<typeof grouped, [names: ["EncodeDecode", "StarterFiles", "CourseEventSetup"]]>,
    "=",
    [
      { group: "Activities"; names: ["StarterFiles", "CourseEventSetup"] },
      { group: "Platform"; names: ["EncodeDecode"] },
    ]
  >;
}
