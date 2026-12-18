/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Problem } from './Problem';
import type { SavedVersion } from './SavedVersion';
/**
 * A watched file of one workspace, as an editor is told it: by the route,
 * with its schema, and by the stream (`WATCHED_STATE`), without.
 */
export type WatchedState = {
    name: string;
    title: string;
    current: (string | null);
    checked_at: (string | null);
    checked_version: (SavedVersion | null);
    problems: Array<Problem>;
    in_effect: (SavedVersion | null);
    in_effect_since: (string | null);
    schema_hash: (string | null);
    schema?: (Record<string, any> | null);
};

