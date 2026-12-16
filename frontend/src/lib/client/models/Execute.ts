/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * One run of one file, against a snapshot, and what came out.
 *
 * Refused when the snapshot is unknown, because output whose subject cannot
 * be named is not evidence of anything.
 */
export type Execute = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
    snapshot: string;
    outputs?: Array<any>;
    ok?: boolean;
};

