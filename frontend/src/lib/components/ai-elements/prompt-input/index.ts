import Root from "./core/root.svelte";
import Header from "./layout/header.svelte";
import Body from "./layout/body.svelte";
import Toolbar from "./layout/toolbar.svelte";
import Tools from "./layout/tools.svelte";
import Textarea from "./controls/textarea.svelte";
import Submit from "./controls/submit.svelte";

export {
	Root,
	Header,
	Body,
	Toolbar,
	Tools,
	Textarea,
	Submit,
	//
	Root as PromptInput,
	Header as PromptInputHeader,
	Body as PromptInputBody,
	Toolbar as PromptInputToolbar,
	Tools as PromptInputTools,
	Textarea as PromptInputTextarea,
	Submit as PromptInputSubmit,
};

export {
	AttachmentsContext,
	getAttachmentsContext,
	setAttachmentsContext,
} from "./context/attachments.svelte.js";

export type {
	PromptInputAttachment as PromptInputAttachmentData,
	PromptInputUploadStatus,
	FileWithId,
	Message,
	Message as PromptInputMessage,
	ChatStatus,
} from "./context/types.js";

export type { FileUIPart } from "ai";
