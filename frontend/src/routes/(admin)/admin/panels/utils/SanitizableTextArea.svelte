<script lang="ts">

    interface Props {
        value: string;
        placeholder?: string;
    }

    let { value = $bindable(), placeholder = "" }: Props = $props();

    const sanitize = () => {
        const quotesRemoved = value.replace(/^"?|"?[\s]*$/g, "");
        const newLinesReplaced = quotesRemoved.replace(/\\n/g, "\n");
        value = newLinesReplaced;
    };
</script>

<div class="flex flex-col h-full p-2">
    <div class="w-full flex-grow">
        <textarea
            class="w-full h-full textarea textarea-bordered"
            {placeholder}
            bind:value
        ></textarea>
    </div>
    <div class="w-full flex flex-row items-center justify-center">
        <button class="btn" onclick={sanitize} disabled={!value}>
            Sanitize
        </button>
    </div>
</div>
