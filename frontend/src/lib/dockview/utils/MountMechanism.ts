import { createDeferred } from "./helpers.js";

/**
re * The recipe to cate a identifier for a component mounted into a panel.
 * 
 * The below properties where chosen as they can guarantee uniqueness, while also preserving helpful information.
 * 
 * @description
 * `viewIndex` allows us to distinguish which view instance the panel belongs to (e.g. ). 
 */
export type IdentifierRecipe = {
  /** The target of the panel to be rendered */
  panelTarget: `${"dock" | "grid" | "split" | "pane"}${
    | ""
    | "header"
    | "watermark"
    | "actions"
    | "tabgroupchip"
    | "dragghost"}`;

  /** The index of the specific view
   * (which the view components _should_ internally keep track of,
   * e.g. this is the first aka 0th-index dockview, or the second aka 1st-index gridview)
   */
  viewIndex: number;
  /** The given id of the panel */
  id: string;
  /** The name of the component to be mounted */
  name: string;
};

type Identifier<Recipe extends IdentifierRecipe> =
  `${Recipe["viewIndex"]}${Recipe["id"]}${Recipe["name"]}`;

export class MountMechanism {
  private deferredMountMap = new Map<
    ReturnType<typeof this.id>,
    ReturnType<typeof createDeferred<Record<string, any>>>
  >();

  static ID = <Recipe extends IdentifierRecipe>({
    viewIndex,
    id,
    name,
  }: Recipe): Identifier<Recipe> => `${viewIndex}${id}${name}`;

  readonly id = MountMechanism.ID;

  await<Exports extends Record<string, any>>(
    identifier: IdentifierRecipe,
    reset = false
  ): Promise<Exports> {
    const mountID = this.id(identifier);
    if (this.deferredMountMap.has(mountID) && !reset)
      return this.deferredMountMap.get(mountID)!.promise as Promise<Exports>;
    const deferredMount = createDeferred<Record<string, any>>();
    this.deferredMountMap.set(mountID, deferredMount);
    return deferredMount.promise as Promise<Exports>;
  }

  get<Exports extends Record<string, any>>(id: ReturnType<typeof this.id>) {
    const deferredMount = this.deferredMountMap.get(id);
    return deferredMount as ReturnType<typeof createDeferred<Exports>> | undefined;
  }

  drop(id: ReturnType<typeof this.id>) {
    this.deferredMountMap.delete(id);
  }

  tryResolveAndDrop<Exports extends Record<string, any>>(
    id: ReturnType<typeof this.id>,
    instance: Exports
  ) {
    this.get(id)?.resolve(instance);
    this.drop(id);
  }
}
