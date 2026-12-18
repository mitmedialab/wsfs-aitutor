/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Attached } from './Attached';
import type { Occurrence } from './Occurrence';
/**
 * One exchange, as the panel reads it back.
 */
export type Turn = {
    message: string;
    at: Occurrence;
    text: string;
    snapshot?: (string | null);
    attached?: Array<Attached>;
    answer?: (string | null);
    failure?: (string | null);
    model?: (string | null);
    thinking?: (string | null);
    parts?: null;
    choices?: Record<string, 'applied' | 'dismissed'>;
};

