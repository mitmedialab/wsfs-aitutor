<script lang="ts">
  import { request } from "$lib/api";
  import Executor from "./utils/Executor.svelte";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Input from "./utils/Input.svelte";
  import RoleSelect, { type Role } from "./utils/RoleSelect.svelte";

  let courseID = $state("");
  let courseEventID = $state("");
  let type: "user" | "role" = $state("user");
  let action: "add" | "remove" = $state("add");
  /** A user's id, for a user block. */
  let value: string = $state("");
  /** A role block hides the activity from that role in its course. */
  let role: Role = $state("student");

  const execute = async (addHistory: AddHistory) => {
    const blocked = type === "role" ? role : value;
    if (!courseEventID || !Boolean(blocked)) {
      return addHistory("error", "Invalid input");
    }

    request("courseEventBlockAdd", "body", {
      course_event_id: courseEventID,
      action,
      value: blocked,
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
  {#if type === "role"}
    <RoleSelect bind:role />
  {:else}
    <Input label="value" bind:value />
  {/if}
</Executor>
