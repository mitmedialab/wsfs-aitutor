/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * Where somebody who opened a guest link lands:
 * `/app/?activity=<activity>&user=<owner>`.
 */
export type GuestLinkLanding = {
    activity: string;
    owner: string;
    workspace_id: string;
    guest: boolean;
};

