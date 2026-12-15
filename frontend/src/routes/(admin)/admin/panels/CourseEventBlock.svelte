<script lang="ts">
  import { request } from "$lib/api";
  import Executor from "./utils/Executor.svelte";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Input from "./utils/Input.svelte";

  let courseID = $state("");
  let courseEventID = $state("");
  let type: "user" | "role" = $state("user");
  let action: "add" | "remove" = $state("add");
  let value: string = $state("");

  const execute = async (addHistory: AddHistory) => {
    if (!courseEventID || !Boolean(value)) {
      return addHistory("error", "Invalid input");
    }

    request("courseEventBlockAdd", "body", {
      course_event_id: courseEventID,
      action,
      value,
      type,
    })
      .then(() => {
        addHistory("success", "Course event block updated");
      })
      .catch((e) => {
        console.error(e);
        addHistory("error", "Failed to update course event block");
      });
  };
</script>

<Executor {execute}>
  <CourseSelect bind:courseID />
  <CourseEventSelect {courseID} bind:courseEventID />
  <select bind:value={type}>
    <option value="user">User</option>
    <option value="role">Role</option>
  </select>
  <select bind:value={action}>
    <option value="add">Add</option>
    <option value="remove">Remove</option>
  </select>
  <Input label="value" bind:value />
</Executor>
