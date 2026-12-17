<!--
  @component
  Edits a course event's name, description, whether students may open each
  other's workspaces in it (peer-to-peer), and when it opens to students: a
  date, a time and a time zone (`ReleaseInput`), loaded as they were set.

  **Calls** `GET /admin/course_event/update` and `POST /admin/course_event/update`,
  and `GET /admin/release` for the preview.
  **For** platform admins, and a course's assistants and instructors for that course's events.
-->
<script lang="ts">
  import { run } from "svelte/legacy";

  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";
  import ReleaseInput, { defaultRelease } from "./utils/ReleaseInput.svelte";
  import SanitizableTextArea from "./utils/SanitizableTextArea.svelte";

  let courseID: string = $state("");
  let courseEventID: string = $state("");

  let forceCourseEventSelectRefreshSymbol = $state(0);

  let name: string = $state("");
  let description: string = $state("");
  let peer2peer: boolean = $state(false);
  let release = $state(defaultRelease());

  run(() => {
    if (courseEventID)
      request("courseEventUpdateGet", "query", {
        courseEventIdStr: courseEventID,
      }).then(
        ({
          name: currentName,
          description: currentDescription,
          peer2peer: currentPeer2Peer,
          release_local,
          time_zone,
        }) => {
          name = currentName;
          description = currentDescription;
          peer2peer = currentPeer2Peer;
          release = { local: release_local, zone: time_zone };
        },
      );
  });

  const execute = async (addHistory: AddHistory) => {
    const stored = await request("courseEventUpdate", "body", {
      course_event_id: courseEventID,
      name,
      description,
      peer2peer,
      release_local: release.local,
      time_zone: release.zone,
    });
    addHistory(
      `Updated course event ${courseEventID}`,
      JSON.stringify({ name, description, released_at: stored.released_at, time_zone: stored.time_zone }),
    );
    forceCourseEventSelectRefreshSymbol++;
  };
</script>

<Executor {execute} action="Save details">
  <div>
    <CourseSelect bind:courseID />
    {#key forceCourseEventSelectRefreshSymbol}
      <CourseEventSelect {courseID} bind:courseEventID />
    {/key}
    <Input label="name" bind:value={name} />
    <SanitizableTextArea bind:value={description} />
    <label>
      <input type="checkbox" bind:checked={peer2peer} />
      Peer-to-peer
    </label>
    <ReleaseInput bind:local={release.local} bind:zone={release.zone} />
  </div>
</Executor>
