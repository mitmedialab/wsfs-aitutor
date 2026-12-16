import { getContext, setContext } from "svelte";

export type AddHistory = (title: string, content: any) => any;

export const addHistoryContextKey = "addHistory";

export const getAddHistory = () => getContext<AddHistory>(addHistoryContextKey);

export const addHistory = {
    get value() {
        return getContext<AddHistory>(addHistoryContextKey);
    },
    set value(value: AddHistory) {
        setContext(addHistoryContextKey, value);
    }
}