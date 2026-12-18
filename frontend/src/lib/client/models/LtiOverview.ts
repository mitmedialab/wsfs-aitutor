/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { LtiContextEntry } from './LtiContextEntry';
import type { LtiPlatformEntry } from './LtiPlatformEntry';
import type { LtiTool } from './LtiTool';
export type LtiOverview = {
    tool: LtiTool;
    platforms: Array<LtiPlatformEntry>;
    contexts: Array<LtiContextEntry>;
};

