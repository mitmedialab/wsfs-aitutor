/**
 * A server for `AgentTokens.svelte`'s tests: the admin routes' answers, kept
 * in memory, and every call recorded.
 */
import { flushSync, mount, unmount, type Component } from "svelte";
import type { AgentTokenEntry, AgentTokens, IssueAgentToken } from "$lib/client";
import { addHistoryContextKey, type AddHistory } from "..";
import History from "../History.svelte";
import type { Api } from "./AgentTokens.svelte";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const day = 24 * 60 * 60 * 1000;
export const inDays = (days: number) => new Date(Date.now() + days * day).toISOString();

export const entry = (changes: Partial<AgentTokenEntry> = {}): AgentTokenEntry => ({
  id: "T1",
  name: "nightly checks",
  issued_by: "admin@example.org",
  created_at: inDays(-1),
  expires_at: inDays(29),
  revoked_at: null,
  last_used_at: null,
  ...changes,
});

/** What a test made would look like, to whoever reads it: not a real token. */
export const TOKEN = "wsfs_agent_made-up-for-a-test";

type Call = ["issue", IssueAgentToken] | ["revoke", string];

export const fake = (start: Partial<AgentTokens> = {}, refuse?: (call: Call) => unknown) => {
  const state: AgentTokens = { enabled: true, tokens: [], ...start };
  const calls: Call[] = [];
  const answer = <T>(call: Call, then: () => T): Promise<T> => {
    calls.push(call);
    const refusal = refuse?.(call);
    return refusal === undefined ? Promise.resolve(then()) : Promise.reject(refusal);
  };
  const api: Api = {
    list: async () => structuredClone(state),
    issue: (request) =>
      answer(["issue", request], () => {
        const newEntry = entry({
          id: `T${state.tokens.length + 1}`,
          name: request.name,
          created_at: new Date().toISOString(),
          expires_at: inDays(request.days),
        });
        state.tokens = [newEntry, ...state.tokens];
        return { token: TOKEN, entry: newEntry };
      }),
    revoke: (id) =>
      answer(["revoke", id], () => {
        const revoked_at = new Date().toISOString();
        state.tokens = state.tokens.map((t) => (t.id === id ? { ...t, revoked_at } : t));
        return state.tokens.find((t) => t.id === id)!;
      }),
  };
  return { api, calls, state };
};

/** Where `History.svelte` keeps what it is given, across visits. */
export const HISTORY_KEY = "admin-history";

/**
 * The panel as the admin page has it: beside the real `History`, and given
 * its `addHistory` the way `PanelViewer` gives it, in the context. What the
 * history is given then lands in localStorage, which `readHistory` reads.
 */
export const withHistory = (Panel: Component<{ api?: Api }>, api: Api) => {
  localStorage.removeItem(HISTORY_KEY);
  const root = document.body.appendChild(document.createElement("div"));
  let add: AddHistory = () => {};
  const history = mount(History, { target: root, props: { setAddHistory: (handler) => (add = handler) } });
  const panel = mount(Panel, {
    target: root,
    props: { api },
    context: new Map([[addHistoryContextKey, (title: string, content: unknown) => add(title, content)]]),
  });
  return {
    root,
    readHistory: () => {
      flushSync();
      return localStorage.getItem(HISTORY_KEY) ?? "";
    },
    cleanUp: () => {
      unmount(panel);
      unmount(history);
      root.remove();
      localStorage.removeItem(HISTORY_KEY);
    },
  };
};
