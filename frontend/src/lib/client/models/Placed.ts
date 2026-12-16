/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { NotPlaced } from './NotPlaced';
import type { PlacedEntry } from './PlacedEntry';
export type Placed = {
    workspace: string;
    entries?: Array<PlacedEntry>;
    refused?: Array<NotPlaced>;
};

