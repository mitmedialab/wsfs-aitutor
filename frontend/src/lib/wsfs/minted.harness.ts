/**
 * What `minted.ts`'s tests call: its functions, with times in and out as ISO
 * strings, which a test can write down. Imported by `minted.ts` as a type only.
 */
import { accepted, localized, mintedAt, offset, reading } from "./minted";

export const mintedIso = (id: string) => mintedAt(id)?.toISOString();

/** A date whose clock says `timezoneOffset`, as `getTimezoneOffset` reports it. */
export const offsetFor = (timezoneOffset: number) =>
  // `String`, because `-0` and `0` are one number to `toEqual` and two here.
  Object.is(offset({ getTimezoneOffset: () => timezoneOffset } as Date), -0)
    ? "-0"
    : String(offset({ getTimezoneOffset: () => timezoneOffset } as Date));

export const readingOf = (instant: string, minutes: number | null) => {
  const read = reading(new Date(instant), minutes);
  return {
    stamp: read.stamp,
    hour: read.local.getUTCHours(),
    offset: read.offset,
    zoned: read.zoned,
    instant: read.instant.toISOString(),
  };
};

export const localizedStamp = (minted: string | null, offset: number) =>
  localized({ minted_at: minted, offset, accepted_at: null })?.stamp;

export const acceptedIso = (at: string | null) =>
  accepted({ minted_at: null, offset: null, accepted_at: at })?.toISOString();
