/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Occurrence } from './Occurrence';
/**
 * One recorded run, as it is read back.
 */
export type ExecutionRecord = {
    transaction: string;
    snapshot: string;
    entry: string;
    at: Occurrence;
    outputs: Array<any>;
    ok: boolean;
};

