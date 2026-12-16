<script lang="ts">
    import { request } from "$lib/api";
    import { getAddHistory } from "..";
    import Executor from "./utils/Executor.svelte";
    import Input from "./utils/Input.svelte";

    interface Props {
        name: string;
    }

    let { name = $bindable() }: Props = $props();

    const addHistory = getAddHistory();

    const execute = async () => {
        const response = await request("createCourse", "body", {
            name,
        });
        addHistory(`Create Course -- ${name}`, response);
    };
</script>

<Executor {execute}>
    <div>
        <Input bind:value={name} label="Name" />
    </div>
</Executor>
