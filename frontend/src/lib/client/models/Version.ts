/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Kind } from './Kind';
import type { Occurrence } from './Occurrence';
import type { Origin } from './Origin';
import type { Standing } from './Standing';
/**
 * One thing this file has said, and where that stands.
 */
export type Version = {
    transaction: string;
    at: Occurrence;
    standing: Standing;
    kind: Kind;
    size?: (number | null);
    why?: (string | null);
    saved_by?: (string | null);
    origin?: (Origin | null);
    kept?: (string | null);
};

