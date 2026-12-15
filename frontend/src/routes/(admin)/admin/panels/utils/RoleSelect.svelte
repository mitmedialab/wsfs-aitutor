<script lang="ts" module>
    import type { routes__admin__user__CreateUser__Request } from "$lib/client";
    export type Role = routes__admin__user__CreateUser__Request["role"];
</script>

<script lang="ts">
    interface Props {
        role: string;
    }

    let { role = $bindable() }: Props = $props();

    const roles: Role[] = ["student", "admin", "instructor", "assistant"];
</script>

<select class="select select-bordered" bind:value={role}>
    {#each roles as role}
        <option value={role}>{role}</option>
    {/each}
</select>
