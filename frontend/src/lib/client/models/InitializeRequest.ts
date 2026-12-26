/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { Create } from './Create';
import type { Delete } from './Delete';
import type { Execute } from './Execute';
import type { Move } from './Move';
import type { Rename } from './Rename';
import type { Reparent } from './Reparent';
import type { Save } from './Save';
import type { Snapshot } from './Snapshot';
import type { Undelete } from './Undelete';
import type { Write } from './Write';
export type InitializeRequest = {
    outbox?: Array<(Create | Delete | Undelete | Rename | Reparent | Move | Write | Save | Snapshot | Execute)>;
};

