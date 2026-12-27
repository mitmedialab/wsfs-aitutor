/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Metadata } from './Metadata';
import type { RejectedTransaction } from './RejectedTransaction';
/**
 * DEPARTURE: `applied_transactions` is transaction ids. The contract echoes back the
 * full requests, which the client already holds and evicts by id.
 */
export type InitializeResponse = {
    token: string;
    entries: Array<Metadata>;
    applied_transactions: Array<string>;
    beside_transactions: Array<string>;
    rejected_transactions: Array<RejectedTransaction>;
};

