/**
 * Which admin panels a person is offered.
 *
 * A platform admin gets every one. Anybody else who reaches this page staffs
 * a course (an assistant or instructor there), and gets the course and
 * activity panels; the routes behind them answer only for the courses that
 * person staffs (`backend/routes/roles.py`), and the course pickers list only
 * those. Running the platform -- making courses and users, enrolling people,
 * issuing agent tokens, registering LMSs, the encode/decode panel -- is for
 * platform admins alone, so those panels
 * are not offered to staff: each would only ever answer 403.
 */
import type { PanelName } from "./catalog";

export const PLATFORM_ONLY = [
  "AgentTokens",
  "BatchCreateEnrollUsers",
  "CreateCourse",
  "CreateUser",
  "EncodeDecode",
  "EnrollUser",
  "LtiSetup",
] as const satisfies readonly PanelName[];

const platformOnly: ReadonlySet<string> = new Set(PLATFORM_ONLY);

/**
 * The panels from `names` that this person is offered, in the order given:
 * all of them for a platform admin, and all but {@link PLATFORM_ONLY} for
 * anybody else.
 */
export const filterOffered = <Name extends string>(names: readonly Name[], platformAdmin: boolean): Name[] =>
  platformAdmin ? [...names] : names.filter((name) => !platformOnly.has(name));

import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace filterOffered {
  /** a platform admin is offered every panel */
  export type PlatformAdmin = Expect<
    Invoke<typeof filterOffered, [["CreateCourse", "GetCourses", "EncodeDecode", "ActivityFiles"], true]>,
    "=",
    ["CreateCourse", "GetCourses", "EncodeDecode", "ActivityFiles"]
  >;
  /** course staff get the course and activity panels, in order, and none of the platform's */
  export type Staff = Expect<
    Invoke<
      typeof filterOffered,
      [
        [
          "ActivityFiles",
          "BatchCreateEnrollUsers",
          "CreateCourse",
          "CreateUser",
          "EncodeDecode",
          "EnrollUser",
          "CourseFiles",
          "GetCourses",
        ],
        false,
      ]
    >,
    "=",
    ["ActivityFiles", "CourseFiles", "GetCourses"]
  >;
}
