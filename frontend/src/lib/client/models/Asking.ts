/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Attaching } from './Attaching';
import type { BoardShown } from './BoardShown';
import type { DocumentShown } from './DocumentShown';
/**
 * A question, and everything needed to answer it in context.
 */
export type Asking = {
    message: string;
    text: string;
    snapshot?: (string | null);
    attached?: Array<Attaching>;
    front?: (string | null);
    open_behind?: Array<string>;
    offset?: (number | null);
    system?: (string | null);
    context?: (string | null);
    model?: (string | null);
    board?: (BoardShown | null);
    document?: (DocumentShown | null);
    thinking?: (string | null);
};

