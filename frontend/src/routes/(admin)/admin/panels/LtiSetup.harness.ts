/**
 * A server for `LtiSetup.svelte`'s tests: the admin routes' answers, kept in
 * memory, and every call recorded.
 */
import type {
  ConnectContext,
  LtiContextEntry,
  LtiOverview,
  LtiPlatformEntry,
} from "$lib/client";
import type { Api } from "./LtiSetup.svelte";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const tool = {
  login_url: "https://tool.example.org/lti/login",
  launch_url: "https://tool.example.org/lti/launch",
  jwks_url: "https://tool.example.org/lti/jwks.json",
};

export const platform = (changes: Partial<LtiPlatformEntry> = {}): LtiPlatformEntry => ({
  id: "P1",
  name: "Example LMS",
  issuer: "https://lms.example.edu",
  client_id: "client-1",
  auth_url: "https://lms.example.edu/auth",
  jwks_url: "https://lms.example.edu/jwks",
  deployments: ["deployment-1"],
  trust_email: false,
  ...changes,
});

export const context = (changes: Partial<LtiContextEntry> = {}): LtiContextEntry => ({
  id: "C1",
  platform_id: "P1",
  platform: "Example LMS",
  deployment_id: "deployment-1",
  context_id: "course-101",
  title: "Intro to Programming",
  label: "CS101",
  course_id: null,
  last_launch_at: "2026-01-05T15:00:00",
  ...changes,
});

export const courses = [
  { id: "K1", name: "Programming, Spring" },
  { id: "K2", name: "Programming, Fall" },
];

type Call =
  | ["save", LtiPlatformEntry]
  | ["remove", string]
  | ["connect", ConnectContext];

export const fake = (
  start: Partial<LtiOverview> = {},
  refuse?: (call: Call) => unknown,
) => {
  const state: LtiOverview = { tool, platforms: [], contexts: [], ...start };
  const calls: Call[] = [];
  const answer = <T>(call: Call, then: () => T): Promise<T> => {
    calls.push(call);
    const refusal = refuse?.(call);
    return refusal === undefined ? Promise.resolve(then()) : Promise.reject(refusal);
  };
  const api: Api = {
    overview: async () => structuredClone(state),
    courses: async () => courses,
    save: (entry) =>
      answer(["save", entry], () => {
        const savedEntry = { ...entry, id: entry.id ?? `P${state.platforms.length + 1}` };
        state.platforms = [...state.platforms.filter((p) => p.id !== savedEntry.id), savedEntry];
        return savedEntry;
      }),
    remove: (id) =>
      answer(["remove", id], () => {
        state.platforms = state.platforms.filter((p) => p.id !== id);
      }),
    connect: (change) =>
      answer(["connect", change], () => {
        state.contexts = state.contexts.map((c) =>
          c.id === change.id ? { ...c, course_id: change.course_id ?? null } : c,
        );
      }),
  };
  return { api, calls, state };
};
