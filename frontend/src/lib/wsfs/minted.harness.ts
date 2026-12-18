/**
 * What `minted.ts`'s tests call: its functions, with times in and out as ISO
 * strings, which a test can write down. Imported by `minted.ts` as a type only.
 */
import { readAcceptTime, localize, readMintTime, offset, readWallClock } from "./minted";

export const formatMintTime = (id: string) => readMintTime(id)?.toISOString();

/** A date whose clock says `timezoneOffset`, as `getTimezoneOffset` reports it. */
export const offsetFor = (timezoneOffset: number) =>
  // `String`, because `-0` and `0` are one number to `toEqual` and two here.
  Object.is(offset({ getTimezoneOffset: () => timezoneOffset } as Date), -0)
    ? "-0"
    : String(offset({ getTimezoneOffset: () => timezoneOffset } as Date));

export const readingOf = (instant: string, minutes: number | null) => {
  const reading = readWallClock(new Date(instant), minutes);
  return {
    stamp: reading.stamp,
    hour: reading.local.getUTCHours(),
    offset: reading.offset,
    zoned: reading.zoned,
    instant: reading.instant.toISOString(),
  };
};

export const localizeToStamp = (mintedTime: string | null, offset: number) =>
  localize({ minted_at: mintedTime, offset, accepted_at: null })?.stamp;

export const formatAcceptTime = (at: string | null) =>
  readAcceptTime({ minted_at: null, offset: null, accepted_at: at })?.toISOString();
