<script lang="ts">
    interface Props {
        checked: boolean;
        label: string;
    }

    let { checked = $bindable(), label }: Props = $props();
</script>

<div class="form-control">
    <label class="label cursor-pointer">
        <span class="label-text">{label}</span>
        <input type="checkbox" bind:checked class="checkbox" />
    </label>
</div>
