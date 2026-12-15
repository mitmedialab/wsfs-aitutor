/**
 * A server for `AgentTokens.svelte`'s tests: the admin routes' answers, kept
 * in memory, and every call recorded.
 */
import type { AgentTokenEntry, AgentTokens, IssueAgentToken } from "$lib/client";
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
        const made = entry({
          id: `T${state.tokens.length + 1}`,
          name: request.name,
          created_at: new Date().toISOString(),
          expires_at: inDays(request.days),
        });
        state.tokens = [made, ...state.tokens];
        return { token: TOKEN, entry: made };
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
