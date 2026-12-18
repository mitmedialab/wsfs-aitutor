/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { WorkspaceConfig } from './WorkspaceConfig';
/**
 * A workspace, as one subscriber sees it.
 */
export type routes__workspace__endpoints__GetWorkspace__Response = {
    shared: boolean;
    peer_to_peer: boolean;
    public: string;
    private: string;
    name: string;
    is_owner: boolean;
    config: WorkspaceConfig;
    user_id: string;
    readonly_filesystem: boolean;
};

