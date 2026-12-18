/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * A rename and a reparent as one transaction.
 *
 * A filesystem `mv` changes where an entry lives and what it is called at
 * once, and doing that as two transactions can half-succeed: the rename
 * lands, the reparent is refused, and the entry ends up somewhere nobody
 * asked for. This presents both tokens and takes both positions or neither.
 */
export type Move = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
    name: string;
    name_version: string;
    parent?: (string | null);
    parent_version: string;
};

