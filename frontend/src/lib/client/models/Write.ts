/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { BinaryBody } from './BinaryBody';
import type { TextBody } from './TextBody';
/**
 * Store new content for a file, if its content is still `content_version`.
 */
export type Write = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
    content_version: string;
    content: (TextBody | BinaryBody);
    draft?: boolean;
    origin?: ('typing' | 'run' | 'question' | 'leaving' | 'rescue' | 'write' | 'restore' | null);
    predecessor?: (string | null);
};

