/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Occurrence } from './Occurrence';
import type { Type } from './Type';
/**
 * Pure namespace, plus the four tokens the next mutation must present.
 *
 * No content descriptor ever appears here: `content_version` names the write
 * to fetch, not what it holds.
 */
export type Metadata = {
    id: string;
    type: Type;
    name: string;
    parent?: (string | null);
    deleted?: (boolean | null);
    name_version: string;
    parent_version: string;
    deleted_version: string;
    content_version?: (string | null);
    document?: (string | null);
    modified_at: Occurrence;
};

