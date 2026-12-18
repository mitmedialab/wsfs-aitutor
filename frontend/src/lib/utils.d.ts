/** A DOM event whose `currentTarget` is known to be a `T`. */
export type EventOnElement<T extends HTMLElement> = Event & {
  currentTarget: EventTarget & T;
};

/** The event and dispatch shapes for a component event `TName` carrying `TPayload`. */
export type EventForDispatch<TName extends string, TPayload extends any> = {
  Event: CustomEvent<TPayload>;
  Dispatch: { [key in TName]: TPayload };
};

/** Anything `new` can be called on to make a `T`. */
export type Constructor<T = any> = new (...args: any[]) => T;
/** Any class, abstract ones included. */
export type AbstractConstructor = abstract new (...args: any) => any;

/** `T` with its intersections flattened, so a hover shows its fields rather than its name. */
export type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;

/** {@link Expand}, all the way down. */
export type ExpandRecursively<T> = T extends object
  ? T extends infer O
    ? { [K in keyof O]: ExpandRecursively<O[K]> }
    : never
  : T;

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

/** The keys of `T` that are not optional. */
export type RequiredKeys<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? never : K;
}[keyof T];

/** The keys of `T` whose values are nullable -- not, despite the name, those marked `?`. */
export type OptionalKeys<T> = {
  [K in keyof T]-?: IsNullable<T[K]> extends true ? K : never;
}[keyof T];

/** `T` without its nullable properties. */
export type OnlyNonNullable<
  T extends Partial<Record<string, unknown | undefined | null>>,
> = {
  [k in keyof T as IsNullable<T[k]> extends true ? never : k]: T[k];
};

/** `T` with every property required and non-null. */
export type ToAllNonNullable<
  T extends Partial<Record<string, unknown | undefined | null>>,
> = {
  [k in keyof T]-?: Exclude<T[k], undefined | null>;
};

/** `T` with every property optional, at every depth. */
export type DeepPartial<T> = {
  [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
};

/** `T` without `Prefix` at its start, if it has it. */
export type TrimLeading<
  T extends string,
  Prefix extends string,
> = T extends `${Prefix}${infer Rest}` ? Rest : T;

/** `T`, or undefined. */
export type Maybe<T> = T | undefined;

/** The tuple `T` without its elements that are `U`. */
export type OmitFromTuple<
  T extends readonly unknown[],
  U,
  Acc extends unknown[] = [],
> = T extends [infer Head, ...infer Tail]
  ? [Head] extends [U]
    ? OmitFromTuple<Tail, U, Acc>
    : OmitFromTuple<Tail, U, [...Acc, Head]>
  : Acc;

export type WithValue<T> = { value: T };

/** One `T`, or several. */
export type SingleOrArray<T> = T | T[];

/** What an array of this type holds. */
export type ArrayElement<ArrayType extends readonly unknown[]> =
  ArrayType extends readonly (infer ElementType)[] ? ElementType : never;

/** The keys of `T` whose values are arrays. */
export type ArrayKeys<T> = {
  [K in keyof T]: T[K] extends any[] ? K : never;
}[keyof T];

/** A one-argument function's argument type. */
export type Parameter<T extends (arg: any) => any> = Parameters<T>[0];
