/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * Where one version of a file stands.
 *
 * Three, not two, because a draft is neither of the others: not what the
 * workspace holds, and not the system declining -- it is what an editor was
 * showing when its file was deleted or became bytes, kept because the client
 * asked for that. Called a refusal, it would be reported as a failure.
 */
export type Standing = 'applied' | 'draft' | 'refused';
