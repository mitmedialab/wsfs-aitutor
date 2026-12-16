<!--
  @component
  A text area for a long text such as a system prompt, with a Sanitize button
  that undoes JSON quoting: for text copied out of a JSON file or a log, where
  it arrives as `"line one\nline two"`.

  Sanitize removes one `"` at the start, and one `"` and any whitespace at the
  end, then turns each literal `\n` into a line break. Nothing else is
  unescaped: a `\"` or `\t` stays as it is. See `sanitizeUndoesJsonQuoting`.
-->
<script lang="ts">
    import type Self from "./SanitizableTextArea.svelte";
    import type { Test, Widen } from "../../../../../../suede.sweater-vest/dsl.import.meta.vitest";

    interface Props {
        /** Bindable. */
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

<!-- TESTS -->

<!--
  Sanitize takes off the quotes around a JSON string and turns its `\n`s into
  line breaks; other escapes are left as they are.
-->
{#snippet sanitizeUndoesJsonQuoting(
    TextArea: typeof Self,
    pocket: { el: HTMLDivElement; value: Widen<""> },
    test: Test,
)}
    <div bind:this={pocket.el}>
        <TextArea bind:value={pocket.value} />
    </div>
    {test(async ({ expect, user, flushSync }) => {
        pocket.value = String.raw`"You are a tutor.\nSay \"hi\".\tBe brief."` + "  \n";
        flushSync();
        await user.click(pocket.el.querySelector("button")!);
        expect(pocket.value).toBe("You are a tutor.\n" + String.raw`Say \"hi\".\tBe brief.`);
    })}
{/snippet}
