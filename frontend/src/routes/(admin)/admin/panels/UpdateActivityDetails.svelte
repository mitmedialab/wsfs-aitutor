<!--
  @component
  Edits an activity's name, whether students may open each other's
  workspaces in it (peer-to-peer), and when it opens to students: a
  date, a time and a time zone (`ReleaseInput`), loaded as they were set.

  **Calls** `GET /admin/activity/update` and `POST /admin/activity/update`,
  and `GET /admin/release` for the preview.
  **For** platform admins, and a course's assistants and instructors for that course's events.
-->
<script lang="ts">
  import { run } from "svelte/legacy";

  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import ActivitySelect from "./utils/ActivitySelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";
  import ReleaseInput, { defaultRelease } from "./utils/ReleaseInput.svelte";

  let courseID: string = $state("");
  let activityID: string = $state("");

  let forceActivitySelectRefreshSymbol = $state(0);

  let name: string = $state("");
  let peer2peer: boolean = $state(false);
  let release = $state(defaultRelease());

  run(() => {
    if (activityID)
      request("activityUpdateGet", "query", {
        activityIdStr: activityID,
      }).then(
        ({
          name: currentName,
          peer2peer: currentPeer2Peer,
          release_local,
          time_zone,
        }) => {
          name = currentName;
          peer2peer = currentPeer2Peer;
          release = { local: release_local, zone: time_zone };
        },
      );
  });

  const execute = async (addHistory: AddHistory) => {
    const answer = await request("activityUpdate", "body", {
      activity_id: activityID,
      name,
      peer2peer,
      release_local: release.local,
      time_zone: release.zone,
    });
    addHistory(
      `Updated activity ${activityID}`,
      JSON.stringify({ name, released_at: answer.released_at, time_zone: answer.time_zone }),
    );
    forceActivitySelectRefreshSymbol++;
  };
</script>

<Executor {execute} action="Save details">
  <div>
    <CourseSelect bind:courseID />
    {#key forceActivitySelectRefreshSymbol}
      <ActivitySelect {courseID} bind:activityID />
    {/key}
    <Input label="name" bind:value={name} />
    <label>
      <input type="checkbox" bind:checked={peer2peer} />
      Peer-to-peer
    </label>
    <ReleaseInput bind:local={release.local} bind:zone={release.zone} />
  </div>
</Executor>
