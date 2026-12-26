<script lang="ts">
	import { cn } from "../../../../ui-utils";
	import {
		setPromptInputTextRegistration,
		type PromptInputTextHandle,
	} from "../context/text-registration.svelte.js";
	import type { Message } from "../context/types.js";

	interface Props {
		class?: string;
		onSubmit: (message: Message, event: SubmitEvent) => void | Promise<void>;
		/** Files dropped on the box or pasted into it. A message carries none: whoever draws the box says so. */
		onFiles: (files: File[]) => void;
		children?: import("svelte").Snippet;
	}
	// indexing

	let { class: className, onSubmit, onFiles, children, ...props }: Props = $props();

	let promptTextHandle = $state<PromptInputTextHandle | null>(null);

	setPromptInputTextRegistration({
		register: (handle) => {
			promptTextHandle = handle;
		},
		unregister: (handle) => {
			if (promptTextHandle === handle) {
				promptTextHandle = null;
			}
		},
	});

	// Kept from the browser, which would open the file in place of the app.
	let handleDragOver = (event: DragEvent) => {
		if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
	};

	let handleDrop = (event: DragEvent) => {
		if (!event.dataTransfer?.types.includes("Files")) return;
		event.preventDefault();
		if (event.dataTransfer.files.length > 0) onFiles([...event.dataTransfer.files]);
	};

	// Cells copied from a spreadsheet, and words from Word, come with a picture
	// of themselves: where there is text, the text is what was meant.
	let handlePaste = (event: ClipboardEvent) => {
		let pasted = event.clipboardData;
		if (!pasted || pasted.files.length === 0 || pasted.types.includes("text/plain")) return;
		event.preventDefault();
		onFiles([...pasted.files]);
	};

	let handleSubmit = async (event: SubmitEvent) => {
		event.preventDefault();
		let form = event.currentTarget as HTMLFormElement;
		let text =
			promptTextHandle?.getValue() ?? ((new FormData(form).get("message") as string) || "");
		try {
			await onSubmit({ text }, event);
			promptTextHandle?.clear();
		} catch (error) {
			// Not cleared: somebody may want to send it again.
			console.error("Submit failed:", error);
		}
	};
</script>

<form
	class={cn("bg-background w-full overflow-hidden rounded-xl border shadow-sm", className)}
	onsubmit={handleSubmit}
	ondragover={handleDragOver}
	ondrop={handleDrop}
	onpaste={handlePaste}
	{...props}
>
	{#if children}
		{@render children()}
	{/if}
</form>
