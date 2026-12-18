/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Problem } from './Problem';
/**
 * A watched file of one workspace, as an editor is told it.
 */
export type WatchedState = {
    name: string;
    current: (string | null);
    looked_at: (string | null);
    in_effect: (string | null);
    in_effect_since: (string | null);
    problems: Array<Problem>;
    schema?: (Record<string, any> | null);
};

