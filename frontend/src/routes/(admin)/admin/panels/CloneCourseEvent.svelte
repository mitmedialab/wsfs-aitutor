<!--
  @component
  A copy of a course event: its description, settings and starter files, under
  a new name, in its own course or another (next term's, say), opening to
  students when the copy's own release says (`ReleaseInput`): today at 00:00
  unless changed, in the original's time zone. Workspaces, access blocks and
  associations are not copied.

  **Calls** `GET /admin/course_event/update` (to suggest the name and the
  zone), `POST /admin/course_event/clone`, and `GET /admin/release` for the
  preview.
  **For** platform admins, and course staff copying between courses they staff.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import { untrack } from "svelte";
  import type { AddHistory } from "..";
  import Checkbox from "./utils/Checkbox.svelte";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";
  import ReleaseInput, { defaultRelease } from "./utils/ReleaseInput.svelte";

  let courseID: string = $state("");
  let courseEventID: string = $state("");
  let elsewhere: boolean = $state(false);
  let targetCourseID: string = $state("");
  let name: string = $state("");
  let release = $state(defaultRelease());

  $effect(() => {
    const id = courseEventID;
    if (!id) return;
    request("courseEventUpdateGet", "query", { courseEventIdStr: id }).then(
      (details) => {
        if (untrack(() => courseEventID) !== id) return;
        name = details.name;
        release.zone = details.time_zone;
      },
    );
  });

  const execute = async (addHistory: AddHistory) => {
    const response = await request("courseEventClone", "body", {
      course_event_id: courseEventID,
      name,
      course_id: elsewhere ? targetCourseID : undefined,
      release_local: release.local,
      time_zone: release.zone,
    });
    addHistory(`Clone Course Event -- ${name}`, response);
  };
</script>

<Executor {execute} action="Copy">
  <div class="flex flex-col gap-2">
    <span class="label-text">Copy</span>
    <CourseSelect bind:courseID />
    <CourseEventSelect {courseID} bind:courseEventID />
    <Checkbox label="Into another course" bind:checked={elsewhere} />
    {#if elsewhere}
      <CourseSelect bind:courseID={targetCourseID} />
    {/if}
    <Input label="Name" bind:value={name} />
    <ReleaseInput bind:local={release.local} bind:zone={release.zone} />
  </div>
</Executor>
