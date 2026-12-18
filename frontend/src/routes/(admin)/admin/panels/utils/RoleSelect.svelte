<!--
  @component
  Picks a role in a course: one of {@link ROLES}.
-->
<script lang="ts" module>
    import type { routes__admin__user__EnrollUser__Request } from "$lib/client";
    /** What somebody is in one course; kept on their enrollment there. */
    export type Role = NonNullable<routes__admin__user__EnrollUser__Request["role"]>;
    /** Every course role, in the order offered. Assistants and instructors administer their course. */
    export const ROLES: Role[] = ["student", "assistant", "instructor"];
</script>

<script lang="ts">
    interface Props {
        /** Bindable. */
        role: Role;
    }

    let { role = $bindable() }: Props = $props();
</script>

<select class="select select-bordered" bind:value={role} aria-label="Role in the course">
    {#each ROLES as one}
        <option value={one}>{one}</option>
    {/each}
</select>
