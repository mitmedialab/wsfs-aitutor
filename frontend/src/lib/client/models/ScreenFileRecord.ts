/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Executed } from './Executed';
/**
 * A file that was on screen with an earlier question, and the runs its
 * terminal showed, as the transcript reads them back (`ChatAttachment`).
 */
export type ScreenFileRecord = {
    entry: string;
    executions?: Array<Executed>;
};

