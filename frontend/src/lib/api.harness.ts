/** What `api.ts`'s tests call: a page that opens, and a server that answers it in each of these ways. */
import { onTestFinished, vi } from "vitest";
import { authorize, authorizedHeaders, authorizeOnceAnswered, base64Encode, openAgainWith, reauthorize, signedInAs } from "./api";
import { ApiError, DefaultService, OpenAPI } from "./client";

/** `answers`: a status, or what a browser throws for no answer at all. The last one is given ever after. */
export const openThePage = async ({ answers }: { answers: (number | "no answer")[] }) => {
  vi.useFakeTimers();
  const token = OpenAPI.TOKEN;
  OpenAPI.TOKEN = undefined;
  onTestFinished(() => {
    OpenAPI.TOKEN = token;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  let asked = 0;
  vi.spyOn(DefaultService, "authToken").mockImplementation((async () => {
    const answer = answers[Math.min(asked++, answers.length - 1)];
    if (answer === "no answer") throw new TypeError("Failed to fetch");
    if (answer === 200) return { access_token: "token", expiration_milliseconds: 60 * 60_000 };
    throw new ApiError({ method: "GET", url: "" }, { url: "", ok: false, status: answer, statusText: "", body: "" }, "");
  }) as unknown as typeof DefaultService.authToken);
  let said = "still asking" as boolean | "still asking";
  void authorizeOnceAnswered().then((isAuthorized) => (said = isAuthorized));
  await vi.advanceTimersByTimeAsync(60_000);
  return { said, asked };
};

/** A page that `was` opened, whose next token is for whoever signed in last in this browser: who it sends as after that, and whether it opened again. */
export const renewAs = async ({ was, is }: { was: string; is: string }) => {
  vi.useFakeTimers();
  const [token, headers] = [OpenAPI.TOKEN, OpenAPI.HEADERS];
  OpenAPI.TOKEN = undefined;
  let opened = 0;
  openAgainWith(() => void (opened += 1));
  onTestFinished(() => {
    [OpenAPI.TOKEN, OpenAPI.HEADERS] = [token, headers];
    openAgainWith();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  let person = was;
  vi.spyOn(DefaultService, "authToken").mockImplementation((async () => ({
    access_token: tokenOf({ sub: person }),
    expiration_milliseconds: 60_000,
  })) as unknown as typeof DefaultService.authToken);
  await authorize();
  person = is;
  const isRenewed = await reauthorize();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  const { Authorization } = (await authorizedHeaders()) as Record<string, string>;
  return { isRenewed, opened, sendsAs: signedInAs(Authorization) };
};

const tokenOf = (claims: { sub?: string }) => ["header", base64Encode(JSON.stringify(claims)), "signature"].join(".");

/** Who is signed in with a token of these claims, or with something that is none. */
export const whoSignedInWith = (claims: { sub?: string } | "no token") =>
  signedInAs(claims === "no token" ? claims : tokenOf(claims));
