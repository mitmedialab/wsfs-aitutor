<!--
  @component
  Makes a course event in a course: its name, description (the tutor's system
  prompt), chat endpoint and date. `CourseEventSetup` does this and the rest
  of an event's setup in one panel.

  **Calls** `POST /admin/course_event/create`.
  **For** platform admins, and a course's assistants and instructors for that course.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import { DateInput } from "date-picker-svelte";
  import { getAddHistory } from "..";
  import Input from "./utils/Input.svelte";
  import Executor from "./utils/Executor.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import { untrack } from "svelte";

  const addHistory = getAddHistory();

  let name: string = $state("");
  let course_id: string = $state("");
  let description: string = $state("");
  let chat_endpoint: string = $state("");
  let date = $state(new Date());

  const execute = async () => {
    const response = await request("courseEventCreate", "body", {
      course_id,
      chat_endpoint,
      description,
      name,
      iso_date: date.toISOString(),
    });
    addHistory(`Create Course Event -- ${name}`, response);
  };

  $effect(() => {
    if (date) untrack(() => date.setHours(0, 0, 0, 0));
  });
</script>

<Executor {execute} action="Create activity">
  <CourseSelect bind:courseID={course_id} />
  <Input label="Name" bind:value={name} />
  <Input label="Description" bind:value={description} />
  <Input label="Chat Endpoint" bind:value={chat_endpoint} />
  <DateInput bind:value={date} timePrecision={null} />
</Executor>
