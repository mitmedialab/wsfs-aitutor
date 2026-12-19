/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { routes__workspace__endpoints__GetWorkspace__Response } from './routes__workspace__endpoints__GetWorkspace__Response';
import type { StarterFile } from './StarterFile';
/**
 * `/workspace/default/owner`'s answer, for a file system that isn't
 * somebody's work. `readonly` says whether the caller may change it.
 */
export type routes__workspace__files__OpenFiles__Response = {
    workspace_id: string;
    raw_workspace_id: string;
    course_name: string;
    activity_name: string;
    workspace: routes__workspace__endpoints__GetWorkspace__Response;
    new: boolean;
    starter_files: Array<StarterFile>;
    encoded_user_id: string;
    model?: (string | null);
    thinking_levels?: (Array<string> | null);
    tutor_changes?: ('never' | 'offer' | 'offer_or_apply' | null);
    tutor_notes?: (boolean | null);
    tutor: boolean;
    chat_title: string;
    chat_description: string;
    chat_placeholder: string;
    layout?: 'full' | 'file' | 'file_and_chat' | 'chat';
    layout_file?: (string | null);
    /**
     * The editors this deployment offers (`EDITORS` on the server), by name: `notebook`, `board`, `deck`, `beat`, `circuit`, `molecule`, `reading`, `json`. Null for every one. A file whose editor is not offered opens as text.
     */
    editors?: (Array<string> | null);
    email?: (string | null);
    readonly?: boolean;
    kind: string;
    title: string;
};

