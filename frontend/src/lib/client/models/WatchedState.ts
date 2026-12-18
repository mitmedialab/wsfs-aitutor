/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Problem } from './Problem';
import type { Saved } from './Saved';
/**
 * A watched file of one workspace, as an editor is told it: by the route,
 * with its schema, and by the stream (`WATCHED`), without.
 */
export type WatchedState = {
    name: string;
    title: string;
    current: (string | null);
    checked: (string | null);
    looked_at: (Saved | null);
    problems: Array<Problem>;
    in_effect: (Saved | null);
    in_effect_since: (string | null);
    schema_hash: (string | null);
    schema?: (Record<string, any> | null);
};

