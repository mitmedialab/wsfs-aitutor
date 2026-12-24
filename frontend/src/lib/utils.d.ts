/** `T` with its intersections flattened, so a hover shows its fields rather than its name. */
export type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;

/** `true` if `T` admits `null` or `undefined`. */
export type IsNullable<T> = null extends T
  ? true
  : undefined extends T
    ? true
    : false;

/** `T` with every nullable property made optional (and non-null when present). */
export type MakeOptionalIfNullable<T> = {
  [K in keyof T as IsNullable<T[K]> extends true ? K : never]?: NonNullable<
    T[K]
  >;
} & {
  [K in keyof T as IsNullable<T[K]> extends false ? K : never]: T[K];
};
