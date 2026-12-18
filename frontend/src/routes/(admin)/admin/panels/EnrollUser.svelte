<!--
  @component
  Enrolls one user (by encoded id) in a course with a role. Enrolling somebody
  already enrolled changes their role there.

  **Calls** `POST /admin/user/enroll`.
  **For** platform admins only (`PLATFORM_ONLY` in `offered.ts`).
-->
<script lang="ts">
  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";
  import RoleSelect, { type Role } from "./utils/RoleSelect.svelte";

  let user_id = $state("");
  let course_id = $state("");
  /** In this course. Enrolling somebody already enrolled changes theirs. */
  let role: Role = $state("student");

  const execute = async (add: AddHistory) => {
    const response = await request("userEnroll", "body", {
      user_id,
      course_id,
      role,
    });
    add(`Enroll User -- ${user_id} to ${course_id} as ${role}`, response);
  };
</script>

<Executor {execute} action="Enroll">
  <div>
    <CourseSelect bind:courseID={course_id} />
    <RoleSelect bind:role />
    <Input bind:value={user_id} label="User ID" />
  </div>
</Executor>
