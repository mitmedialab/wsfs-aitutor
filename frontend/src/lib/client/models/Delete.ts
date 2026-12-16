/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Seen } from './Seen';
/**
 * Delete an entry, if it is still the one `seen` describes.
 */
export type Delete = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
    seen: Seen;
};

