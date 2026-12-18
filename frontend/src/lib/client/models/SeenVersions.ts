/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * Every token of the entry a delete was looking at.
 *
 * Delete is the destructive operation, and the question worth asking is not
 * "has the deleted flag moved" -- it almost never has -- but "is this still
 * the thing I was told to destroy".
 */
export type SeenVersions = {
    name_version: string;
    parent_version: string;
    deleted_version: string;
    content_version: (string | null);
};

