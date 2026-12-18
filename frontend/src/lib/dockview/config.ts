import type { Renderables, ViewAPI, ViewKey } from ".";
import type { Chainable, TryGet } from "./utils/types";

/**
 * Builds the options `addComponentPanel` / `addSnippetPanel` take, by
 * chaining: each call sets one option and returns the builder, and calling
 * the builder itself returns the options. `direction`, `reference` (a panel)
 * and `group` set the `position`.
 *
 * @example
 * api.addComponentPanel("file", params, panel<"dock">().id("b").reference("a").direction("right")());
 */
export const panel = <T extends ViewKey>(type?: T) => {
  type API = ViewAPI<T, Renderables<T>>;
  type ExtractConfigParameter<Key extends string> = TryGet<Key, API> extends (
    ...args: infer Args
  ) => any
    ? Args[2]
    : never;

  type ConfigParameter = Exclude<
    ExtractConfigParameter<"addSnippetPanel"> &
      ExtractConfigParameter<"addComponentPanel">,
    undefined
  >;
  type Position = TryGet<"position", ConfigParameter>;
  type Reference = string;

  type WithReference<T = any> = { reference: T };

  /** Only views that place panels relative to a group have this at all. */
  type Group = Extract<Position, { referenceGroup: unknown }>["referenceGroup"];

  /** A group itself, its api, or its id — each of them knows the id. */
  type GroupReference = [Group] extends [never]
    ? never
    : Group | { id: string };

  interface ConfigBuilder {
    direction: (
      direction: TryGet<"direction", Position>
    ) => ConfigBuilder & Chainable<ConfigParameter, ConfigBuilder>;
    reference: (
      reference: Reference | WithReference<Reference>
    ) => ConfigBuilder & Chainable<ConfigParameter, ConfigBuilder>;
    group: (
      group: GroupReference
    ) => ConfigBuilder & Chainable<ConfigParameter, ConfigBuilder>;
    (): Exclude<ConfigParameter, undefined>;
  }

  let options = {} as Record<string, any>;

  const proxy = new Proxy(() => options, {
    get(_, prop) {
      switch (prop as keyof ConfigBuilder) {
        case "direction":
          return ((direction) => {
            options["position"] ??= {};
            options["position"]["direction"] = direction;
            return proxy;
          }) satisfies ConfigBuilder["direction"];
        case "reference":
          return ((reference) => {
            options["position"] ??= {};
            options["position"]["referencePanel"] =
              typeof reference === "string"
                ? reference
                : (reference as WithReference).reference;
            return proxy;
          }) satisfies ConfigBuilder["reference"];
        case "group":
          return ((group) => {
            options["position"] ??= {};
            options["position"]["referenceGroup"] =
              typeof group === "string" ? group : (group as { id: string }).id;
            return proxy;
          }) satisfies ConfigBuilder["group"];
        default:
          return (setting: any) => {
            options[prop as string] = setting;
            return proxy;
          };
      }
    },
  }) as Chainable<ConfigParameter, ConfigBuilder> & ConfigBuilder;

  return proxy;
};
