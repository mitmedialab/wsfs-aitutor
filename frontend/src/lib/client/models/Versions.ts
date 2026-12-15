/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * One entry, at the transactions a client was looking at.
 *
 * Every field but `id` is optional so that a caller can ask about as little
 * as it knows. A client replicating a whole filesystem sends all four; one
 * asking only what a file held sends `content_version` alone.
 */
export type Versions = {
    id: string;
    name_version?: (string | null);
    parent_version?: (string | null);
    deleted_version?: (string | null);
    content_version?: (string | null);
};

