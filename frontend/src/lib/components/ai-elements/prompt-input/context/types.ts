/** A file as a question carries it: its bytes are in `url`, a data URL, unless they are somewhere already. */
export interface FileUIPart {
	type: "file";
	url: string;
	mediaType: string;
	filename?: string;
}

export type PromptInputUploadStatus = "uploading" | "uploaded" | "error";

export interface PromptInputAttachment {
	id: string;
	file: File;
	filename: string;
	mediaType: string;
	previewUrl?: string;
	remoteUrl?: string;
	uploadStatus?: PromptInputUploadStatus;
	error?: string;
}

export type FileWithId = PromptInputAttachment;

export interface Message {
	text: string;
	files?: FileUIPart[];
	attachments: PromptInputAttachment[];
}

export type ChatStatus = "submitted" | "streaming" | "error" | "ready";

export type PromptInputMessage = Message;
