import { getContext, setContext } from "svelte";

/**
 * Adds one entry to the admin page's History pane: a heading, and whatever
 * the panel wants shown under it as a JSON tree.
 *
 * The History pane keeps every entry in `localStorage`, so nothing secret
 * belongs in `content`. See `AgentTokens`'s `keepsTheTokenOutOfTheHistory`.
 */
export type AddHistory = (title: string, content: any) => any;

/** The context key a panel's {@link AddHistory} is found under. */
export const addHistoryContextKey = "addHistory";

/**
 * The {@link AddHistory} that `PanelViewer` put in this panel's context.
 * `undefined` when a panel is mounted on its own, as a test may mount it.
 * Call it during component initialization, as with any `getContext`.
 */
export const getAddHistory = () => getContext<AddHistory>(addHistoryContextKey);

/**
 * The same context as a property: read it to get, assign it to set. Both
 * must happen during component initialization.
 */
export const addHistory = {
    get value() {
        return getContext<AddHistory>(addHistoryContextKey);
    },
    set value(value: AddHistory) {
        setContext(addHistoryContextKey, value);
    }
}
