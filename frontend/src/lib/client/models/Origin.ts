/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * Where a version came from: what was happening when it was made.
 *
 * A browser says the first seven of its own (`contract.Save.origin`,
 * `contract.Write.origin`). The last three are the server's to say, and no
 * request may claim them.
 */
export type Origin = 'typing' | 'run' | 'question' | 'leaving' | 'rescue' | 'write' | 'restore' | 'tutor' | 'program' | 'merge';
