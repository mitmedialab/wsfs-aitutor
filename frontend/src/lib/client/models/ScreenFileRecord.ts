/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { ExecutionRecord } from './ExecutionRecord';
/**
 * A file that was on screen with an earlier question, and the runs its
 * terminal showed, as the transcript reads them back (`ChatAttachment`).
 */
export type ScreenFileRecord = {
    entry: string;
    executions?: Array<ExecutionRecord>;
    editor?: (string | null);
    focused?: boolean;
    picture?: (string | null);
};

