/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { ScreenFile } from './ScreenFile';
/**
 * A question, and everything needed to answer it in context.
 */
export type UserQuery = {
    message_id: string;
    text: string;
    workspace_snapshot_id?: (string | null);
    files_on_screen?: Array<ScreenFile>;
    focused_path?: (string | null);
    background_tab_paths?: Array<string>;
    offset?: (number | null);
    system?: (string | null);
    context?: (string | null);
    model?: (string | null);
    thinking_level?: (string | null);
};

