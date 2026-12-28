/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Origin } from './Origin';
/**
 * One version of a watched file, as the file's history has it.
 */
export type SavedVersion = {
    version: string;
    saved_at: (string | null);
    saved_by: (string | null);
    origin?: (Origin | null);
};

