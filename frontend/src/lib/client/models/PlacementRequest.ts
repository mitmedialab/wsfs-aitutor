/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * Paths, and the text each should hold.
 *
 * NO `prune`, and no way to ask for one. Deleting everything a body did not
 * name is a thing a host may mean and a client may not, so it stays where
 * the host is -- an argument to the in-process `Mounted.place`, never a
 * field on the wire. See `PlaceFiles`.
 */
export type PlacementRequest = {
    files?: Record<string, string>;
};

