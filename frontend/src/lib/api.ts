import { DefaultService, OpenAPI, ApiError } from "./client/";
import type { MakeOptionalIfNullable, Expand } from "./utils";
import type { NavigationTarget } from "@sveltejs/kit";

/** A refresh in flight, shared by everyone who is waiting for one. */
let authorizePromise: Promise<boolean> | null = null;

type Endpoint = keyof typeof DefaultService;
type Method = (...args: any) => any;
type Arg<T extends Method> = Parameters<T>[0];
type WithBody<TBody = any> = { requestBody: TBody };

type RequestBodyKey = "requestBody";
type FormDataKey = "formData";
type UsesRequestBodyType = "body";
type UsesFormDataType = "form";
type UseQueryParamsType = "query";

type RequestType = UsesRequestBodyType | UseQueryParamsType | UsesFormDataType;

type ErrorHandler = { onError: (error: ApiError) => any };

type OptionalErrorHandler = Partial<ErrorHandler>;

/**
 * What `request` takes after the endpoint's name: how the generated client
 * wants its argument (`"body"`, `"form"` or `"query"`), then the argument,
 * plus an optional `onError`.
 */
export type APIRequestBody<Key extends keyof typeof DefaultService> =
  (typeof DefaultService)[Key] extends Method
    ? RequestBodyKey extends keyof Parameters<(typeof DefaultService)[Key]>[0]
      ? [
          type: UsesRequestBodyType,
          data: MakeOptionalIfNullable<
            Parameters<(typeof DefaultService)[Key]>[0][RequestBodyKey]
          > &
            OptionalErrorHandler,
        ]
      : FormDataKey extends keyof Parameters<(typeof DefaultService)[Key]>[0]
        ? [
            type: UsesFormDataType,
            data: MakeOptionalIfNullable<
              Parameters<(typeof DefaultService)[Key]>[0][FormDataKey]
            > &
              OptionalErrorHandler,
          ]
        : [
            type: UseQueryParamsType,
            data: MakeOptionalIfNullable<
              Parameters<(typeof DefaultService)[Key]>[0]
            > &
              OptionalErrorHandler,
          ]
    : [error: "Non-method / service key provided"];

//type X<Key> = Service<Key> extends never ? never : RequestBodyKey extends keyof Service<Key> ?

type MaybeNullable<T, Optional extends boolean> = Optional extends true
  ? T | null
  : T;

/** What endpoint `Key` answers with: awaited, as a promise, or as the client's cancelable promise. */
export type APIResponse<
  Key extends keyof typeof DefaultService,
  AwaitedOrNot extends "promise" | "awaited" | "cancelable" = "awaited",
  Nullable extends boolean = false,
> = (typeof DefaultService)[Key] extends Method
  ? AwaitedOrNot extends "awaited"
    ? MaybeNullable<Awaited<ReturnType<(typeof DefaultService)[Key]>>, Nullable>
    : AwaitedOrNot extends "promise"
      ? Promise<
          MaybeNullable<
            Awaited<ReturnType<(typeof DefaultService)[Key]>>,
            Nullable
          >
        >
      : ReturnType<(typeof DefaultService)[Key]>
  : "Invalid key";

type Cancelable<T> = Promise<T> & { cancel: () => void };

/**
 * A promise that can still be canceled after something has been awaited in
 * front of it.
 *
 * The generated client hands back a `CancelablePromise`, and a caller that
 * supersedes a request cancels the one it no longer wants. Waiting for a
 * token first means the thing to cancel may not exist yet when `cancel` is
 * called -- so the cancellation is remembered and spent on whichever call is
 * in flight, including one that has not been made yet.
 */
const cancelable = <T>(
  run: (track: <P>(call: P) => P) => Promise<T>,
): Cancelable<T> => {
  let inFlight: { cancel?: () => void } | undefined;
  let canceled = false;

  const promise = run((call) => {
    inFlight = call as { cancel?: () => void };
    if (canceled) inFlight.cancel?.();
    return call;
  }) as Cancelable<T>;

  promise.cancel = () => {
    canceled = true;
    inFlight?.cancel?.();
  };

  return promise;
};

/**
 * One request, made with a live token, and made a second time if the server
 * says the token was not live after all.
 *
 * The second attempt is safe precisely because it only ever follows a 401: a
 * request refused for its token was refused BEFORE it did anything, so
 * sending it again cannot repeat an effect. Nothing else is retried here.
 */
const send = <T>(key: string, method: Method, payload: unknown): Cancelable<T> =>
  cancelable<T>(async (track) => {
    const isTokenNeeded = needsToken(key);
    if (isTokenNeeded) await fresh();
    try {
      return (await track(method(payload))) as T;
    } catch (error) {
      const isUnauthorized = error instanceof ApiError && error.status === 401;
      if (!isTokenNeeded || !isUnauthorized || !(await reauthorize())) throw error;
      return (await track(method(payload))) as T;
    }
  });

/** `onError` as it has always behaved, with `cancel` carried over the catch. */
const handleErrors = <T>(call: Cancelable<T>, onError: ErrorHandler["onError"]) =>
  Object.assign(
    call.catch((error: unknown) =>
      error instanceof ApiError ? onError(error) : error,
    ),
    { cancel: call.cancel },
  );

/**
 * Call the backend through the generated client, by endpoint name, with a
 * live token.
 *
 * Waits for a token first (except for the endpoints that issue one), and on
 * a 401 re-authorizes once and sends the request once more. The result can
 * be canceled with `.cancel()`, even before the request has been made. With
 * `onError`, an `ApiError` resolves to what it returns instead of rejecting.
 *
 * @example
 * const courses = await request("coursesList");
 * const { token } = await request("collaborationToken", "query", { room });
 */
export function request<
  Key extends Endpoint,
  Entry = (typeof DefaultService)[Key],
  // Update to handle queries with bodies
  NoBody extends boolean = Entry extends Method
    ? Arg<Entry> extends WithBody
      ? false
      : keyof Arg<Entry> extends "autoconnect"
        ? true
        : false
    : false,
>(
  key: NoBody extends true ? Key : never,
): Expand<APIResponse<Key, "cancelable">>;

/**
 * Call the backend by endpoint name, with a payload: `"body"`, `"form"` or
 * `"query"`, then the data. Waits for a token, retries once on a 401 and can
 * be canceled, like the call without one. With `onError` in the data, an
 * `ApiError` resolves to what it returns instead of rejecting.
 */
export function request<Key extends Endpoint, Payload>(
  key: Key,
  ...details: APIRequestBody<Key> & [RequestType, Payload]
): Payload extends ErrorHandler
  ? APIResponse<Key, "cancelable"> | ReturnType<Payload["onError"]>
  : APIResponse<Key, "cancelable">;

export function request<Key extends Endpoint, Payload>(
  key: Key,
  ...details: (APIRequestBody<Key> & [RequestType, Payload]) | []
): APIResponse<Key, "cancelable"> {
  const method = DefaultService[key] as Method;

  if (details.length === 0)
    return send(key, method, {}) as APIResponse<Key, "cancelable">;

  const [type, data] = details as APIRequestBody<Key>;
  const payload =
    type === "body"
      ? { requestBody: data }
      : type === "form"
        ? { formData: data }
        : type === "query"
          ? data
          : (Error("Invalid request type") as APIRequestBody<Key>[1]);

  const { onError } = data as OptionalErrorHandler;
  const call = send(key, method, payload);

  return (onError ? handleErrors(call, onError) : call) as APIResponse<
    Key,
    "cancelable"
  >;
}

/**
 * The access token, and the one place that keeps it alive.
 *
 * An access token lives fifteen minutes; a class sits for an hour. What used
 * to close that gap was a single `setTimeout`, and a single timer is exactly
 * one thing that has to not go wrong. A laptop that sleeps through it, a
 * refresh answered 401 because somebody logged out in another tab, a network
 * blip that rejects it: any of those and the chain simply ENDED. No further
 * renewal was scheduled, nobody was sent to the login page, and the tab went
 * on presenting a dead token to loops that retry for ever -- which is what a
 * steady drizzle of 401s in the server log actually is.
 *
 * So the timer is now only an optimization, and three other things carry it:
 *
 *   ON DEMAND  -- anything about to make a request that needs a token waits
 *                 for a live one first, so a missed renewal costs a wait
 *                 rather than a failure.
 *   ON WAKING  -- a tab coming back, or a machine coming back online, is
 *                 exactly when a timer was missed. Both ask.
 *   ON REFUSAL -- a 401 that gets through anyway is answered by
 *                 re-authorizing once and sending the request once more.
 *
 * A refresh that could not be MADE is retried with backoff. A refresh that
 * was REFUSED is the session being over, and the only honest answer to that
 * is the login page.
 */

/** Renew this long before the token runs out, rather than one second before. */
const reauthorizeBufferTimeMilliseconds = 60_000;
/** Never schedule a renewal so soon that renewing becomes a loop. */
const soonestRefreshMilliseconds = 5_000;
const refreshRetryMinMilliseconds = 2_000;
const refreshRetryMaxMilliseconds = 60_000;
/** The same for a page that is opening, with somebody watching it. */
const soonestAskAgainMilliseconds = 1_000;
const latestAskAgainMilliseconds = 8_000;

let stopAutoRefresh = true;
/** When the token stops counting as live -- its expiry, less the buffer. */
let renewAtMilliseconds = 0;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let refreshBackoff = refreshRetryMinMilliseconds;
let isWatchingForWake = false;
let isLeaving = false;
/** When renewing last failed, so demand cannot outrun the backoff. */
let lastFailureMilliseconds = 0;
/** Whether that was the server's answer, and not the want of one. */
let wasRefused = false;

/**
 * Endpoints that ESTABLISH a token rather than present one.
 *
 * They must not wait for one (the refresh would wait on itself), and a 401
 * from them is an answer rather than something to recover from -- including
 * the routes a logged-out page is allowed to call.
 */
const needsToken = (key: string) =>
  key !== "authToken" && !key.endsWith("Unauthorized");

/** Whether this tab is in a session at all -- has ever held a token. */
const inSession = () => typeof OpenAPI.TOKEN === "string";

/** Whether the token in hand is good for a while yet. */
const live = () => inSession() && Date.now() < renewAtMilliseconds;

/**
 * How long before expiry to stop calling a token live.
 *
 * Never more than half of what it was given, so a deployment that shortens
 * the token's life cannot leave every token born already due for renewal --
 * which would make each request renew before making itself.
 */
const bufferFor = (lifetimeMilliseconds: number) =>
  Math.min(reauthorizeBufferTimeMilliseconds, lifetimeMilliseconds / 2);

const jitter = (delay: number) => delay / 2 + Math.random() * (delay / 2);

/**
 * A live token, waited for if getting one is already in flight.
 *
 * False means there is no getting one: this tab is not in a session, and a
 * request about to be made without a token is the caller's business rather
 * than a failure to report here.
 */
export const fresh = async (): Promise<boolean> => {
  if (authorizePromise) return authorizePromise;
  if (live()) return true;
  if (!inSession() || justFailed()) return false;
  return refresh();
};

/**
 * Whether renewing has only just failed.
 *
 * Demand asks for a token whenever one is wanted, and a client with nothing
 * to talk to wants one every time the sync loop comes round. Without this,
 * every one of those would be its own attempt and the backoff would never
 * get to do its job.
 */
const justFailed = () =>
  Date.now() - lastFailureMilliseconds < refreshRetryMinMilliseconds;

/**
 * One re-authorization for however many callers want one.
 *
 * Single-flight, and cleared when it settles -- the promise used to be left
 * in place for ever, so a refresh that rejected once made every later request
 * chain off a rejected promise and fail for the life of the page.
 */
const refresh = (): Promise<boolean> => {
  if (authorizePromise) return authorizePromise;
  const attempt = authorize().finally(() => {
    if (authorizePromise === attempt) authorizePromise = null;
  });
  authorizePromise = attempt;
  return attempt;
};

/** Re-authorize for a caller holding a refusal in its hand. */
export const reauthorize = async (): Promise<boolean> =>
  inSession() && !justFailed() ? refresh() : false;

const scheduleRefresh = () => {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(
    () => {
      if (!stopAutoRefresh) void refresh();
    },
    Math.max(renewAtMilliseconds - Date.now(), soonestRefreshMilliseconds),
  );
};

/** A refresh that could not be made. Ask again, further off each time. */
const retryLater = () => {
  if (stopAutoRefresh || !inSession()) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refresh(), jitter(refreshBackoff));
  refreshBackoff = Math.min(refreshBackoff * 2, refreshRetryMaxMilliseconds);
};

/**
 * The session is over -- the server refused to renew it.
 *
 * A tab that never held a token is not a session that ended: it is a page
 * that has not logged in, and whoever asked knows better than this does
 * where to send it.
 */
const endSession = () => {
  stopAutoRefresh = true;
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  renewAtMilliseconds = 0;
  if (inSession()) toLogin();
};

const toLogin = () => {
  if (isLeaving || typeof window === "undefined") return;
  isLeaving = true;
  OpenAPI.TOKEN = undefined;
  window.location.href = loginHref(
    window.location.pathname + window.location.search,
  );
};

let openAgain: () => void;

/** What opens the page again once somebody else has signed in: `reopen`, or loading it anew. */
export const openAgainWith = (reopen: () => void = () => window.location.reload()): void => void (openAgain = reopen);
openAgainWith();

/**
 * Somebody else has signed in in this browser. What this page has open, and
 * what waits in it, is the other person's (`wsfs/kept.ts`), so it takes no
 * token of theirs.
 */
const makeWay = () => {
  stopAutoRefresh = true;
  clearTimeout(refreshTimer);
  if (isLeaving) return;
  isLeaving = true;
  openAgain();
};

/**
 * The events that mean a timer was missed.
 *
 * A background tab is throttled and a sleeping machine does not run timers
 * at all, so the moment either comes back is the moment to check whether the
 * token outlived the gap -- before anything it does gets refused.
 */
const watchForMissedRefreshes = () => {
  if (isWatchingForWake || typeof window === "undefined") return;
  isWatchingForWake = true;

  const refreshOnWake = () => {
    if (stopAutoRefresh || authorizePromise || live()) return;
    void refresh();
  };

  window.addEventListener("online", refreshOnWake);
  window.addEventListener("pageshow", refreshOnWake);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshOnWake();
  });
};

/**
 * Get a new access token from the refresh cookie, and keep it renewed.
 *
 * True on success. False if the server refused (the session is over: a tab
 * that held a token is sent to `/login`) or could not be asked (retried
 * later, with backoff), or answered for somebody else (the page is opened
 * again: {@link makeWay}). Most callers want {@link fresh} instead, which
 * reuses a live token.
 */
export const authorize = async (): Promise<boolean> => {
  OpenAPI.CREDENTIALS = "include"; // make configured based on dev?
  OpenAPI.WITH_CREDENTIALS = true;

  let renewal: Awaited<ReturnType<typeof DefaultService.authToken>> | null =
    null;
  let refusal: unknown = null;

  try {
    /**
     * Straight to the service rather than through `request`: this is the
     * call that GETS a token, so it cannot be one that waits for one, and
     * its failures have to be told apart rather than flattened to `false`.
     */
    renewal = await DefaultService.authToken({});
  } catch (error) {
    refusal = error;
  }

  if (renewal === null) {
    /**
     * REFUSED and UNANSWERED are different things. 401 is the server saying
     * this session is over -- the refresh cookie has aged out, or somebody
     * logged out, which invalidates every device at once. Anything else is
     * this client failing to ask, and asking again is the whole remedy.
     */
    lastFailureMilliseconds = Date.now();
    wasRefused = refusal instanceof ApiError && refusal.status < 500 && refusal.status !== 429;
    if (refusal instanceof ApiError && refusal.status === 401) endSession();
    else retryLater();
    return false;
  }

  const [before, now] = [signedInAs(), signedInAs(renewal.access_token)];
  if (before !== undefined && now !== before) {
    lastFailureMilliseconds = Date.now();
    makeWay();
    return false;
  }

  OpenAPI.TOKEN = renewal.access_token;
  renewAtMilliseconds =
    Date.now() +
    renewal.expiration_milliseconds -
    bufferFor(renewal.expiration_milliseconds);
  refreshBackoff = refreshRetryMinMilliseconds;
  lastFailureMilliseconds = 0;
  stopAutoRefresh = false;
  scheduleRefresh();
  watchForMissedRefreshes();

  return true;
};

/**
 * The header, for callers that build their own requests.
 *
 * Waits for a live token like everything else does, and sends NO header
 * rather than `Bearer undefined` when there is none -- the string was
 * reaching the server as a token it could not read, which is a different
 * 401 from the one it actually was.
 */
export const authorizedHeaders = async (): Promise<HeadersInit> => {
  await fresh();
  return {
    ...(typeof OpenAPI.TOKEN === "string" ? { Authorization: `Bearer ${OpenAPI.TOKEN}` } : {}),
    ...(OpenAPI.HEADERS as Record<string, string> | undefined),
  };
};

/**
 * Have every request say which generation of rooms this page was opened under
 * (`collaboration/index.ts`). The server does nothing for a page of another
 * one (412): see `workspace/old-page.ts`.
 */
export const openedUnder = (generation: string | null | undefined): void => {
  OpenAPI.HEADERS = { "X-Rooms-Generation": generation ?? "" };
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A route, in the shape the backend's login page hands back afterwards. */
export const base64Encode = (query: string) =>
  btoa(
    Array.from(encoder.encode(query), (b) => String.fromCharCode(b)).join(""),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** The other way: what `/login` reads out of `?route=` to go back to. */
export const base64Decode = (encodedText: string) =>
  decoder.decode(
    Uint8Array.from(
      atob(
        encodedText
          .replace(/-/g, "+")
          .replace(/_/g, "/")
          .padEnd(Math.ceil(encodedText.length / 4) * 4, "="),
      ),
      (c) => c.charCodeAt(0),
    ),
  );

/**
 * The login page, told where to send somebody back to afterwards.
 *
 * AT THE SITE ROOT, whichever page asks: `/login` is one route of this app,
 * beside `/app/` and `/admin/`, and the backend's OAuth callbacks send people
 * to the same address (`login_page` in `backend/routes/auth.py`).
 */
export const loginHref = (returnTo?: string) =>
  returnTo ? `/login?route=${base64Encode(returnTo)}` : "/login";

/**
 * {@link authorize}, asked until the server answers. Only its answer says that
 * nobody is signed in: a page opened while the server restarts used to send a
 * student who was to `/login`.
 */
export const authorizeOnceAnswered = async (): Promise<boolean> => {
  for (let wait = soonestAskAgainMilliseconds; !(await authorize()); wait = Math.min(wait * 2, latestAskAgainMilliseconds)) {
    if (wasRefused) return false;
    await new Promise((resolve) => setTimeout(resolve, jitter(wait)));
  }
  return true;
};

/**
 * Whether this tab holds a session, and if it does not, off to `/login`.
 *
 * `route.id` IS THE PATH TO COME BACK TO, which is why the workspace passes
 * its `pathname` there.
 */
export const authorizeOrRedirect = async ({
  route: { id },
  url,
}: Pick<NavigationTarget, "route" | "url">) => {
  const isAuthorized = await authorizeOnceAnswered();
  if (!isAuthorized) window.location.href = loginHref(id ? id + url.search : undefined);
  return isAuthorized;
};

/**
 * Who is signed in, as the server names them, which is in the access token.
 * Undefined with no token, or one that can't be read.
 */
export const signedInAs = (token: unknown = OpenAPI.TOKEN): string | undefined => {
  try {
    return (JSON.parse(base64Decode((token as string).split(".")[1]!)) as { sub?: string }).sub;
  } catch {
    return undefined;
  }
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { openThePage, renewAs, whoSignedInWith } from "./api.harness";

declare namespace authorizeOnceAnswered {
  /**
   * A page that opens while the server is away, or restarting behind its
   * proxy, waits for it. Nobody is sent to sign in for want of an answer.
   */
  export type Opening = Table<
    typeof openThePage,
    [
      [args: [{ answers: [200] }], expected: { said: true; asked: 1 }],
      [args: [{ answers: [401] }], expected: { said: false; asked: 1 }],
      [args: [{ answers: ["no answer", 502, 200] }], expected: { said: true; asked: 3 }],
      [args: [{ answers: [503, 401] }], expected: { said: false; asked: 2 }],
    ]
  >;
}

declare namespace authorize {
  /**
   * The refresh cookie is the browser's, not the page's: once somebody else
   * has signed in there, a page is given their token. It doesn't send as them
   * what the one before typed. It opens again, once.
   */
  export type SomebodyElse = Table<
    typeof renewAs,
    [
      [args: [{ was: "ada"; is: "ada" }], expected: { isRenewed: true; opened: 0; sendsAs: "ada" }],
      [args: [{ was: "ada"; is: "ben" }], expected: { isRenewed: false; opened: 1; sendsAs: "ada" }],
    ]
  >;
}

declare namespace base64Encode {
  /**
   * URL-safe and unpadded, so the route survives a query string untouched:
   * `+` and `/` become `-` and `_`, and the trailing `=` go.
   */
  export type UrlSafe = Table<
    typeof base64Encode,
    [
      [args: [query: "/app/?w=1"], expected: "L2FwcC8_dz0x"],
      [args: [query: ">>>?"], expected: "Pj4-Pw"],
    ]
  >;
}

declare namespace base64Decode {
  /** reads back what `base64Encode` wrote, padding and all, in any script */
  export type RoundTrip = Table<
    typeof base64Decode,
    [
      [args: [encodedText: "L2FwcC8_dz0x"], expected: "/app/?w=1"],
      [args: [encodedText: "Pj4-Pw"], expected: ">>>?"],
      [args: [encodedText: "L2FwcC8_bmFtZT3DqQ"], expected: "/app/?name=é"],
    ]
  >;
}

declare namespace signedInAs {
  /** the claims of a token name its person; what is not a token names nobody */
  export type Token = Table<
    typeof whoSignedInWith,
    [
      [args: [claims: { sub: "U-1" }], expected: "U-1"],
      [args: [claims: {}], expected: undefined],
      [args: [claims: "no token"], expected: undefined],
    ]
  >;
}

declare namespace loginHref {
  /** with somewhere to go back to, it travels encoded in `?route=`; without, the bare page */
  export type Back = Table<
    typeof loginHref,
    [
      [args: [returnTo: "/app/?w=1"], expected: "/login?route=L2FwcC8_dz0x"],
      [args: [], expected: "/login"],
    ]
  >;
}
