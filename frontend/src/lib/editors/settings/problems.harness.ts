/**
 * What `problems.ts`'s type tests call. Test code: imported as a type by the
 * module it tests, and a value only in the test suede.nests generates.
 * Everyone here is made up.
 */
import type { SavedVersion } from "../../client";
import { problemsAbout, standingOf } from "./problems";

/** A version saved by somebody, at no time the server can say: the words then leave the time out. */
const createSaved = (version: string | null, by: string): SavedVersion | null =>
  version === null ? null : { version, saved_at: null, saved_by: by };

/** A made-up `settings.json`, standing as given. */
const stateOf = (current: string | null, lookedAt: string | null, inEffect: string | null, problems = 0) => ({
  name: "settings.json",
  title: "Activity settings",
  current,
  checked_at: lookedAt === null ? null : "2026-12-01T15:00:00Z",
  checked_version: createSaved(lookedAt, "bob@example.edu"),
  problems: Array.from({ length: problems }, () => ({ where: "/slug", what: "Not a link name.", blocks: true })),
  in_effect: createSaved(inEffect, "ada@example.edu"),
  in_effect_since: inEffect === null ? null : "2026-12-01T15:00:00Z",
  schema_hash: null,
  schema: null,
});

/** `standingOf` for a made-up file whose version in effect took effect at one fixed moment, saved by ada. */
export const standingIn = (current: string | null, lookedAt: string | null, inEffect: string | null) =>
  standingOf(stateOf(current, lookedAt, inEffect));

/** `problemsAbout` for a made-up file whose last-checked version bob saved. */
export const aboutIn = (current: string | null, lookedAt: string | null, problems: number) =>
  problemsAbout(stateOf(current, lookedAt, "v0", problems));
