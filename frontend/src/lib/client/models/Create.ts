/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { BinaryBody } from './BinaryBody';
import type { TextBody } from './TextBody';
import type { Type } from './Type';
/**
 * Make a file or a folder, with the id the client minted for it.
 *
 * The transaction is also the new entry's first version of every property.
 */
export type Create = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
    type: Type;
    name: string;
    parent?: (string | null);
    content: ((TextBody | BinaryBody) | null);
};

