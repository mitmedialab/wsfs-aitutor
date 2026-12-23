/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Occurrence } from './Occurrence';
import type { ScreenFileRecord } from './ScreenFileRecord';
import type { SentRead } from './SentRead';
/**
 * One exchange, as the panel reads it back.
 */
export type Turn = {
    message_id: string;
    at: Occurrence;
    text: string;
    workspace_snapshot_id?: (string | null);
    files_on_screen?: Array<ScreenFileRecord>;
    answer?: (string | null);
    failure?: (string | null);
    cut_short?: ('stopped' | 'interrupted' | null);
    token?: (string | null);
    model?: (string | null);
    thinking_level?: (string | null);
    parts?: null;
    choices?: Record<string, 'applied' | 'dismissed'>;
    tabs_behind?: Array<string>;
    sent?: (Array<SentRead> | null);
};

