<!--
  @component
  Makes an activity in a course: its name, chat endpoint and when it opens
  to students, as a date, a time and a time zone (`ReleaseInput`). Today at 00:00 in this browser's zone, unless
  changed: open at once. The rest of its setup (its link, starter files,
  layout and tutor) is its settings file, in `ActivityFiles`.

  **Calls** `POST /admin/activity/create`, and `GET /admin/release` for the preview.
  **For** platform admins, and a course's assistants and instructors for that course.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import { getAddHistory } from "..";
  import Input from "./utils/Input.svelte";
  import Executor from "./utils/Executor.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import ReleaseInput, { defaultRelease } from "./utils/ReleaseInput.svelte";

  const addHistory = getAddHistory();

  let name: string = $state("");
  let course_id: string = $state("");
  let chat_endpoint: string = $state("");
  let release = $state(defaultRelease());

  const execute = async () => {
    const response = await request("activityCreate", "body", {
      course_id,
      chat_endpoint,
      name,
      release_local: release.local,
      time_zone: release.zone,
    });
    addHistory(`Create Activity -- ${name}`, response);
  };
</script>

<Executor {execute} action="Create activity">
  <CourseSelect bind:courseID={course_id} />
  <Input label="Name" bind:value={name} />
  <Input label="Chat Endpoint" bind:value={chat_endpoint} />
  <ReleaseInput bind:local={release.local} bind:zone={release.zone} />
</Executor>
