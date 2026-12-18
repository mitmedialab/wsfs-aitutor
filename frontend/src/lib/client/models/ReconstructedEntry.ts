/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { BinaryBody } from './BinaryBody';
import type { TextBody } from './TextBody';
/**
 * What those transactions said -- whichever way each of them went.
 *
 * Nothing here says whether a transaction was accepted. That is deliberate:
 * the question this answers is what the USER WAS SEEING, and a client shows
 * its own queued work before the server has ruled on it. A transaction later
 * refused still described the screen at the moment it was taken.
 */
export type ReconstructedEntry = {
    id: string;
    name?: (string | null);
    parent?: (string | null);
    deleted?: (boolean | null);
    content?: ((TextBody | BinaryBody) | null);
    unresolved_versions?: Array<string>;
};

