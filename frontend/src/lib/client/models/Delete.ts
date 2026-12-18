/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { SeenVersions } from './SeenVersions';
/**
 * Delete an entry, if it is still the one `seen_versions` describes.
 */
export type Delete = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
    seen_versions: SeenVersions;
};

