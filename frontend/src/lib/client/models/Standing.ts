/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * Where one version of a file stands.
 *
 * Three, not two, because a draft is neither of the others: not what the
 * workspace holds, and not the system declining -- it is a client saying it
 * could not share this yet. Telling a user their own caution was a refusal
 * would report it as a failure.
 */
export type Standing = 'applied' | 'draft' | 'refused';
