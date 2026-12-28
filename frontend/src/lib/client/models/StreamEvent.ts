/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Event } from './Event';
import type { Location } from './Location';
import type { Metadata } from './Metadata';
import type { Occurrence } from './Occurrence';
import type { Origin } from './Origin';
/**
 * DEPARTURE: a create's metadata rides in `value`, as every other event's
 * payload does. The contract spreads it over the event, where its `type`
 * ("file"/"folder") is shadowed by the event's own `type` ("create") and the
 * client can no longer tell a file from a folder.
 *
 * `transaction` does the job the old `version` field did as well: it is the
 * id of the transaction this event announces, which IS the new token for the
 * property it changed. On an event for property P, set the value and set P's
 * token to `transaction`.
 */
export type StreamEvent = {
    type: Event;
    id: string;
    transaction: string;
    value?: (Metadata | Location | string | boolean | null);
    document?: (string | null);
    user?: (string | null);
    origin?: (Origin | null);
    at: Occurrence;
};

