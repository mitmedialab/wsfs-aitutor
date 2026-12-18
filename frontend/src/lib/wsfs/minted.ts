/**
 * When something happened, out of the id it happened as -- and on whose clock.
 *
 * A UUIDv7 carries the Unix epoch MILLISECOND it was minted in its first 48
 * bits, and this client mints a transaction's id the moment the user acts. So
 * "when did this happen here" is already in the id, and the server reads it
 * back out of the primary key rather than being told it twice.
 *
 * WHAT A v7 DOES NOT CARRY IS A TIMEZONE, and that is the part worth being
 * clear about. Its timestamp is an INSTANT counted from the epoch, and an
 * instant is the same number everywhere on earth -- which is exactly the
 * property you want for ordering and storage, and exactly the wrong one for
 * "show me the time I saw on my own clock". Someone who works in Los Angeles on
 * Monday and in London on Tuesday mints ids that say nothing about which was
 * which, and rendering both in the reader's current zone moves Monday's work by
 * eight hours. So the offset travels beside the id, on the transaction, and
 * `localize` is what puts the two back together.
 */
import type { Occurrence, Transaction } from "./contract";

const MILLISECONDS_BEGIN_AT = 80n;

const V7 = "7";

const MINUTE = 60_000;

/**
 * Where a derived instant stops being sayable, and the bound is the WIRE's, not
 * this runtime's. A Date reaches the year 275760 and 48 bits of milliseconds
 * reach 10889, so JavaScript alone would happily read a broken clock's id as a
 * date in the hundred-and-eighth century -- but the server derives the same
 * number out of the same id and cannot express a year past 9999, so it would
 * answer "unknown" where this answered "10889". The client's optimistic entry
 * and the confirmed one behind it must not disagree about that, and the
 * cheapest way to guarantee it is for both to stop in the same place.
 */
const UNSAYABLE = Date.UTC(10_000, 0, 1);

/** A hex string of the whole 128 bits -- the dashes carry no information. */
const bits = (id: string) => BigInt(`0x${id.replace(/-/g, "")}`);

/**
 * The variant nibble, at index 19, whose top two bits must be `10` for an id to
 * be an RFC 4122 UUID at all -- so `8`, `9`, `a` or `b`.
 */
const RFC_4122 = new Set("89abAB");

/**
 * Both halves of the check, and the second half is not pedantry: the server
 * reads `UUID.version`, which Python reports as null unless the VARIANT is RFC
 * 4122 too. An id with a 7 in the version nibble and anything else in the
 * variant one would otherwise be a v7 here and not one there -- the same
 * disagreement between the optimistic entry and the confirmed one behind it
 * that `UNSAYABLE` exists to prevent.
 */
const isV7 = (id: string) => id[14] === V7 && RFC_4122.has(id[19] ?? "");

/**
 * The instant a UUIDv7 was minted, or undefined if it was not one.
 *
 * Undefined rather than a throw: the contract PREFERS v7 and does not require
 * it, so an id minted some other way is silence about when, not an error. It is
 * also whoever-minted-it's clock, which is worth remembering before showing it
 * next to `accepted_at` -- see `Occurrence`.
 */
export const readMintTime = (id: Transaction): Date | undefined => {
  if (!isV7(id)) return undefined;
  let milliseconds: number;
  try {
    milliseconds = Number(bits(id) >> MILLISECONDS_BEGIN_AT);
  } catch {
    // Shaped like a v7 in the two nibbles checked above and still not hex. The
    // server rejects such a string before it reaches its own reader; this runs
    // on the read path of every event and must not be the thing that throws.
    return undefined;
  }
  return milliseconds < UNSAYABLE ? new Date(milliseconds) : undefined;
};

/**
 * This client's minutes EAST of UTC, the sign the wire wants.
 *
 * The negative-zero check is not defensive padding: negating a zero in
 * JavaScript produces `-0`, so a client running in UTC would report a value
 * that is `0` over JSON and fails `Object.is(x, 0)` in every test and
 * comparison this side of it.
 *
 * Written as `Object.is` rather than the shorter `|| 0`, which catches the same
 * case and one more: an Invalid Date makes `getTimezoneOffset()` NaN, and NaN
 * is falsy, so `|| 0` would answer 0 -- a client claiming UTC because its clock
 * was unreadable. Wrong in a way nothing downstream could notice.
 */
export const offset = (at: Date = new Date()): number => {
  const minutes = -at.getTimezoneOffset();
  return Object.is(minutes, -0) ? 0 : minutes;
};

/** `+02:00`, `-07:00`, `Z` -- how an offset is written down. */
export const formatOffset = (minutes: number): string => {
  if (minutes === 0) return "Z";
  const pad = (value: number) => String(value).padStart(2, "0");
  const size = Math.abs(minutes);
  return `${minutes < 0 ? "-" : "+"}${pad(Math.floor(size / 60))}:${pad(size % 60)}`;
};

/**
 * A wall clock reading, in the zone the transaction was made in.
 *
 * SHIFTED INTO UTC, and read back with the UTC getters. `Date` renders in the
 * runtime's zone and nothing can talk it out of that, so the only way to show
 * another zone's clock through one is to move the instant until the runtime
 * agrees -- and the obvious move, shifting by the gap between the two zones,
 * has a hole in it. It lands the result in the RUNTIME's zone, which has DST,
 * and one hour every spring does not exist there at all: asked to render 02:30
 * on the morning the clocks go forward, a Los Angeles runtime answers 03:30,
 * because there is no instant it could mean. Shifting into UTC has no such
 * hour, because UTC has no transitions, so every wall clock in every zone is
 * representable and the answer does not depend on where the reader is sitting.
 *
 * The cost is the reading rule, and it is the whole of the contract here:
 *
 *     at.local.getUTCHours()                          // the hour they saw
 *     at.local.toLocaleString("en-GB", { timeZone: "UTC" })
 *     at.stamp                                        // or just use this
 *
 * `local` is therefore NOT the moment it came from and must never be compared
 * or sorted -- `instant` is the one that is real.
 *
 * With no offset recorded there is nothing to shift to, so the reading is in
 * the reader's own zone and `zoned` is false: a caller can say "shown in your
 * time" rather than claiming a zone nobody was in.
 */
export type Reading = {
  /** The real instant. Compare and sort with this one. */
  instant: Date;
  /** The wall clock they saw, readable through the UTC getters. Never compare. */
  local: Date;
  /** Minutes east of UTC that the reading is against. */
  offset: number;
  /** Whether that offset is the transaction's own or the reader's fallback. */
  zoned: boolean;
  /** RFC 3339 in that zone: `2026-08-19T19:30:00.000-07:00`. Unambiguous. */
  stamp: string;
};

export const readWallClock = (instant: Date, minutes?: number | null): Reading => {
  const zoned = minutes !== undefined && minutes !== null;
  const offsetMinutes = zoned ? minutes : offset(instant);
  const local = new Date(instant.getTime() + offsetMinutes * MINUTE);
  return {
    instant,
    local,
    offset: offsetMinutes,
    zoned,
    stamp: `${local.toISOString().slice(0, -1)}${formatOffset(offsetMinutes)}`,
  };
};

/**
 * When a transaction happened on the client that made it, on that client's
 * clock -- which is the one to show a user their own history on.
 *
 * This is the boundary where wire data becomes a call to `readWallClock`, so it is
 * where an unparseable one stops. `readWallClock` itself stays strict: a Reading
 * built from an instant that is not one would carry NaN in every field and a
 * `stamp` that throws on the way out, and silence is only the right answer
 * for something that arrived from somewhere else.
 */
export const localize = (at: Occurrence): Reading | undefined => {
  if (at.minted_at == null) return undefined;
  const instant = new Date(at.minted_at);
  return Number.isNaN(instant.getTime()) ? undefined : readWallClock(instant, at.offset);
};

/**
 * When the server accepted it. Always in the READER's zone: a server clock has
 * no zone anybody was standing in, and this is the half to trust when a client
 * that has been offline for a week disagrees with it.
 */
export const readAcceptTime = (at: Occurrence): Date | undefined =>
  at.accepted_at == null ? undefined : new Date(at.accepted_at);


// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type {
  Expect,
  Invoke,
  Table,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  formatAcceptTime,
  localizeToStamp,
  formatMintTime,
  offsetFor,
  readingOf,
} from "./minted.harness";

declare namespace readMintTime {
  /** a v7 carries its millisecond in its first 48 bits; anything else is silence, not a throw */
  export type Cases = Table<
    typeof formatMintTime,
    [
      [args: [id: "01a01976-a100-7000-8000-000000000001"], expected: "2026-08-19T10:00:00.000Z"],
      /** a v4 says nothing about when */
      [args: [id: "01a01976-a100-4000-8000-000000000001"], expected: undefined],
      /** a 7 in the version nibble and the wrong VARIANT is not a v7 -- Python would say so too */
      [args: [id: "01a01976-a100-7000-c000-000000000001"], expected: undefined],
      /** shaped like a v7 in both nibbles and still not hex: the read path must not throw */
      [args: [id: "zzzzzzzz-zzzz-7zzz-8zzz-zzzzzzzzzzzz"], expected: undefined],
      /** the last millisecond the server can say, and the first it cannot */
      [args: [id: "e677d21f-dbff-7000-8000-000000000000"], expected: "9999-12-31T23:59:59.999Z"],
      [args: [id: "e677d21f-dc00-7000-8000-000000000000"], expected: undefined],
    ]
  >;
}

declare namespace offset {
  /** minutes EAST of UTC, the sign the wire wants -- and UTC is 0, never -0 */
  export type Cases = Table<
    typeof offsetFor,
    [
      [args: [timezoneOffset: 0], expected: "0"],
      [args: [timezoneOffset: 420], expected: "-420"],
      [args: [timezoneOffset: -330], expected: "330"],
    ]
  >;

  /** an unreadable clock is NaN, not a client claiming UTC */
  export type Unreadable = Expect<Invoke<typeof offsetFor, [timezoneOffset: typeof NaN]>, "=", "NaN">;
}

declare namespace formatOffset {
  export type Cases = Table<
    typeof formatOffset,
    [
      [args: [minutes: 0], expected: "Z"],
      [args: [minutes: -420], expected: "-07:00"],
      [args: [minutes: 330], expected: "+05:30"],
      [args: [minutes: 60], expected: "+01:00"],
      [args: [minutes: -570], expected: "-09:30"],
    ]
  >;
}

declare namespace readWallClock {
  /** the wall clock they saw, in the zone the transaction was made in */
  export type Zoned = Expect<
    Invoke<typeof readingOf, [instant: "2026-08-20T02:30:00.000Z", minutes: -420]>,
    "=",
    { stamp: "2026-08-19T19:30:00.000-07:00"; hour: 19; offset: -420; zoned: true; instant: "2026-08-20T02:30:00.000Z" }
  >;

  /**
   * 02:30 on the morning Los Angeles springs forward does not exist THERE, and
   * still reads as 02:30 here -- shifting into UTC has no such hour.
   */
  export type SpringForward = Expect<
    Invoke<typeof readingOf, [instant: "2026-03-08T10:30:00.000Z", minutes: -480]>,
    "matches",
    { stamp: "2026-03-08T02:30:00.000-08:00"; hour: 2 }
  >;

  /** with no offset recorded, the reader's own zone -- and it says it is not zoned */
  export type Unzoned = Expect<
    Invoke<typeof readingOf, [instant: "2026-08-20T02:30:00.000Z", minutes: null]>,
    "matches",
    { zoned: false }
  >;
}

declare namespace localize {
  export type Cases = Table<
    typeof localizeToStamp,
    [
      [args: [mintedTime: "2026-08-20T02:30:00.000Z", offset: 60], expected: "2026-08-20T03:30:00.000+01:00"],
      /** nothing minted, nothing to say */
      [args: [mintedTime: null, offset: 60], expected: undefined],
      /** something from elsewhere that is not a time is silence, not NaN in every field */
      [args: [mintedTime: "not a time", offset: 60], expected: undefined],
    ]
  >;
}

declare namespace readAcceptTime {
  export type Cases = Table<
    typeof formatAcceptTime,
    [
      [args: [at: "2026-08-20T02:30:00.000Z"], expected: "2026-08-20T02:30:00.000Z"],
      [args: [at: null], expected: undefined],
    ]
  >;
}
