/**
 * What `problems.ts`'s type tests call. Test code: imported as a type by the
 * module it tests, and a value only in the test suede.nests generates.
 */
import { standingOf } from "./problems";

/** `standingOf` for a made-up file whose version in effect took effect at one fixed moment. */
export const standingIn = (current: string | null, lookedAt: string | null, inEffect: string | null) =>
  standingOf({
    name: "settings.json",
    current,
    looked_at: lookedAt,
    in_effect: inEffect,
    in_effect_since: inEffect === null ? null : "2026-12-01T15:00:00Z",
    problems: [],
    schema: null,
  });
