/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * Put an entry in another folder (None: the workspace's top level), if
 * its parent is still `parent_version`.
 */
export type Reparent = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
    parent?: (string | null);
    parent_version: string;
};

