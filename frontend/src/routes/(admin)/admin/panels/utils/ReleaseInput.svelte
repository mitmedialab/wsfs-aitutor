<!--
  @component
  When an activity opens to students, for the admin panels: a date, a time
  and a time zone, as a clock in that zone reads them. `local` and `zone` are
  what the admin routes take as `release_local` and `time_zone`.

  THE SERVER WORKS OUT THE INSTANT. Each change asks `GET /admin/release`,
  which converts without storing, and the line under the fields shows its
  answer twice: on the chosen zone's clock, and on this browser's. So the
  browser only formats an instant it was given (`Intl.DateTimeFormat` with
  `timeZone`); it never adds or subtracts an offset. The answer also says
  what the server will make of a time the clocks skip (02:30 on
  spring-forward day is stored as 03:30), and refuses what it can't read.

  The zones offered are this browser's (`Intl.supportedValuesOf`), with UTC
  and the current `zone` added when it doesn't list them. Start a new
  activity, or a copy of one, with `defaultRelease()`; a copy takes the
  original's zone (`CloneActivity`).

  **Calls** `GET /admin/release`.
-->
<script lang="ts" module>
  /** This browser's time zone: `America/New_York`. */
  export const browserZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

  /**
   * Today at 00:00 on this browser's calendar, in this browser's zone: so a
   * new activity opens at once, unless staff choose otherwise.
   */
  export const defaultRelease = (): { local: string; zone: string } => {
    const today = new Date();
    const two = (n: number) => String(n).padStart(2, "0");
    return {
      local: `${today.getFullYear()}-${two(today.getMonth() + 1)}-${two(today.getDate())}T00:00`,
      zone: browserZone(),
    };
  };

  /**
   * `iso` on a clock in `zone`, with the zone's abbreviation: "Tue, Jan 5,
   * 2027, 9:00 AM EST". A zone this browser doesn't know is shown as UTC;
   * text that isn't an instant, as it is.
   */
  export const formatInZone = (iso: string, zone: string): string => {
    const options: Intl.DateTimeFormatOptions = {
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    };
    const instant = new Date(iso);
    if (Number.isNaN(instant.getTime())) return iso;
    try {
      return new Intl.DateTimeFormat(undefined, { ...options, timeZone: zone }).format(instant);
    } catch {
      return new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" }).format(instant);
    }
  };

  /** This browser's zones, with UTC and `also` added when missing, in order. */
  const zonesWith = (also: string): string[] => {
    const knownZones = new Set(Intl.supportedValuesOf("timeZone"));
    knownZones.add("UTC");
    if (also) knownZones.add(also);
    return [...knownZones].sort();
  };
</script>

<script lang="ts">
  import { request } from "$lib/api";
  import type { Release } from "$lib/client";
  import type Self from "./ReleaseInput.svelte";
  import type { Test, Widen } from "../../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "../panel.harness";

  interface Props {
    /** The wall-clock time, `2027-01-05T09:00`; bindable. */
    local: string;
    /** The IANA zone `local` is read in, `America/New_York`; bindable. */
    zone: string;
    /** The zone of the second clock in the preview: this browser's, unless a test says. */
    here?: string;
  }

  let { local = $bindable(), zone = $bindable(), here = browserZone() }: Props = $props();

  /** `local`'s two halves; either may be empty while it is being edited. */
  const day = $derived(local.split("T")[0] ?? "");
  const time = $derived((local.split("T")[1] ?? "").slice(0, 5));
  const zones = $derived(zonesWith(zone));

  /**
   * The server's reading of a wall clock (`wallClock`) in a zone, or why it
   * refused: the last one answered, which may trail the fields by a request.
   */
  let reading = $state<{ release: Release; wallClock: string } | { refusal: string } | undefined>();

  const detail = (e: any): string =>
    typeof e?.body?.detail === "string" ? e.body.detail : (e?.message ?? String(e));

  /** A counter, so a slow answer for an earlier value never lands on a later one. */
  let requestSeq = 0;
  $effect(() => {
    const [releaseLocal, timeZone] = [local, zone];
    const mine = ++requestSeq;
    request("releasePreview", "query", { releaseLocal, timeZone }).then(
      (release) => mine === requestSeq && (reading = { release, wallClock: releaseLocal }),
      (e) => mine === requestSeq && (reading = { refusal: detail(e) }),
    );
  });

  const preview = $derived.by(() => {
    if (!reading) return "";
    if ("refusal" in reading) return reading.refusal;
    const { released_at, time_zone, release_local } = reading.release;
    const there = formatInZone(released_at, time_zone);
    const shiftNote =
      release_local.slice(0, 16) !== reading.wallClock.slice(0, 16)
        ? ` (${reading.wallClock.slice(11, 16)} doesn't happen that day there: the clocks go forward)`
        : "";
    const open = Date.parse(released_at) <= Date.now() ? " Students may open it now." : "";
    const yours = here === time_zone ? ", your time" : `, ${formatInZone(released_at, here)} here`;
    return `Opens ${there}${shiftNote}${yours}.${open}`;
  });
</script>

<div class="flex flex-col gap-1" data-region="release">
  <span class="label-text">Opens to students</span>
  <div class="flex flex-wrap gap-2">
    <label class="input input-bordered flex items-center gap-2">
      Date
      <input
        type="date"
        class="grow"
        value={day}
        oninput={(e) => (local = `${e.currentTarget.value}T${time || "00:00"}`)}
      />
    </label>
    <label class="input input-bordered flex items-center gap-2">
      Time
      <input
        type="time"
        class="grow"
        value={time}
        oninput={(e) => (local = `${day}T${e.currentTarget.value}`)}
      />
    </label>
    <label class="select">
      <span class="label">Time zone</span>
      <select bind:value={zone}>
        {#each zones as name (name)}
          <option value={name}>{name.replaceAll("_", " ")}</option>
        {/each}
      </select>
    </label>
  </div>
  <span
    class="text-xs"
    class:opacity-60={!reading || "release" in reading}
    class:text-error={reading && "refusal" in reading}
    data-region="release-preview">{preview}</span
  >
</div>

<!-- TESTS, against the admin routes in memory (see `panel.harness.ts`). -->

<!--
  The fields show the wall clock and zone they were given, and the line under
  them the server's reading of it: on that zone's clock, then on this
  browser's. A time the clocks skip says what it became.
-->
{#snippet previewsTheServersReading(
  ReleaseInput: typeof Self,
  pocket: { el: HTMLDivElement; local: Widen<"2027-03-14T02:30">; zone: Widen<"America/New_York"> },
  h: typeof harness,
  test: Test,
)}
  {@const server = h.serve({
    releasePreview: () => ({
      released_at: "2027-03-14T03:30:00-04:00",
      time_zone: "America/New_York",
      release_local: "2027-03-14T03:30",
    }),
  })}
  <div bind:this={pocket.el}>
    <ReleaseInput bind:local={pocket.local} bind:zone={pocket.zone} here="Europe/Paris" />
  </div>
  {test(async ({ expect }) => {
    try {
      await h.sleep(10);
      const field = (type: string) => pocket.el.querySelector(`input[type="${type}"]`) as HTMLInputElement;
      expect(field("date").value).toBe("2027-03-14");
      expect(field("time").value).toBe("02:30");
      expect(pocket.el.querySelector("select")!.value).toBe("America/New_York");
      expect(server.to("releasePreview").map(({ args }) => [args.releaseLocal, args.timeZone])).toEqual([
        ["2027-03-14T02:30", "America/New_York"],
      ]);

      // 03:30 EDT on the zone's clock, then 08:30 CET (GMT+1) on this one's.
      const preview = pocket.el.querySelector('[data-region="release-preview"]')!.textContent!;
      expect(preview).toMatch(/^Opens .*Mar 14, 2027.* 3:30.*EDT \(02:30 doesn't happen that day there/);
      expect(preview).toMatch(/, .*Mar 14, 2027.* 8:30.*(CET|GMT\+1) here\.$/);
    } finally {
      server.restore();
    }
  })}
{/snippet}

<!--
  Changing the date, the time or the zone changes what is bound, and asks the
  server again; what it refuses is said in place of the preview. Clearing the
  date leaves the time as it was.
-->
{#snippet editsTheWallClockAndZone(
  ReleaseInput: typeof Self,
  pocket: { el: HTMLDivElement; local: Widen<"2027-01-05T09:00">; zone: Widen<"UTC"> },
  h: typeof harness,
  test: Test,
)}
  {@const server = h.serve({
    releasePreview: ({ releaseLocal, timeZone }: { releaseLocal: string; timeZone: string }) => {
      if (timeZone === "Asia/Tokyo") throw h.refusal(422, "Unknown time zone 'Asia/Tokyo': give an IANA name.");
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(releaseLocal))
        throw h.refusal(422, `'${releaseLocal}' is not a date and time.`);
      return { released_at: `${releaseLocal}:00+00:00`, time_zone: timeZone, release_local: releaseLocal };
    },
  })}
  <div bind:this={pocket.el}>
    <ReleaseInput bind:local={pocket.local} bind:zone={pocket.zone} here="UTC" />
  </div>
  {test(async ({ expect, user }) => {
    try {
      await h.sleep(10);
      const field = (type: string) => pocket.el.querySelector(`input[type="${type}"]`) as HTMLInputElement;
      const preview = () => pocket.el.querySelector('[data-region="release-preview"]')!.textContent!;
      expect(preview()).toContain(", your time.");

      field("date").value = "2027-02-01";
      field("date").dispatchEvent(new Event("input", { bubbles: true }));
      await h.sleep(10);
      field("time").value = "17:45";
      field("time").dispatchEvent(new Event("input", { bubbles: true }));
      await h.sleep(10);
      expect(pocket.local).toBe("2027-02-01T17:45");

      await user.selectOptions(pocket.el.querySelector("select")!, "Asia/Tokyo");
      await h.sleep(10);
      expect(pocket.zone).toBe("Asia/Tokyo");
      expect(preview()).toBe("Unknown time zone 'Asia/Tokyo': give an IANA name.");
      expect(server.to("releasePreview").map(({ args }) => [args.releaseLocal, args.timeZone])).toEqual([
        ["2027-01-05T09:00", "UTC"],
        ["2027-02-01T09:00", "UTC"],
        ["2027-02-01T17:45", "UTC"],
        ["2027-02-01T17:45", "Asia/Tokyo"],
      ]);

      await user.selectOptions(pocket.el.querySelector("select")!, "UTC");
      field("date").value = "";
      field("date").dispatchEvent(new Event("input", { bubbles: true }));
      await h.sleep(10);
      expect([pocket.local, field("time").value]).toEqual(["T17:45", "17:45"]);
      expect(preview()).toBe("'T17:45' is not a date and time.");
    } finally {
      server.restore();
    }
  })}
{/snippet}
