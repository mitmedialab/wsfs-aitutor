/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { WorkspaceConfig } from './WorkspaceConfig';
export type routes__workspace__endpoints__SubscribeToWorkspace__Response = {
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

