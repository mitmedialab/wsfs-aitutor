/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { SentFile } from './SentFile';
/**
 * Where to listen for the answer.
 *
 * The message id comes back too, though the client minted it: a client that
 * asked twice is told which question this is the answer to, rather than
 * having to assume.
 */
export type QueryReceipt = {
    message_id: string;
    token: string;
    sent?: (Array<SentFile> | null);
};

