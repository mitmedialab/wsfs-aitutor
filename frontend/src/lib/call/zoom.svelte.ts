/**
 * A video call beside a shared workspace, through Zoom's Video SDK.
 *
 * WHAT IT DOES, and all it does: join the workspace's session, hear and be
 * heard, show and see video, leave. No screen sharing, recording, chat or
 * settings. Zoom's own sample app offers all of those, and the browser
 * already shares a screen better than a call panel this size could.
 *
 * THE TICKET COMES FIRST, before the SDK is loaded: it is the server saying
 * whether this person may be in this call at all (see `backend/routes/call.py`),
 * and somebody it turns away should not wait for a video library to arrive
 * only to be told no.
 *
 * THE SDK IS LOADED ON JOIN, with `import()`, so it is its own chunk and a
 * workspace nobody calls from never fetches it. Its media workers come from
 * Zoom's CDN (`"Global"`), not from this app.
 *
 * EVERYTHING ZOOM SAYS ABOUT WHO IS HERE IS READ AGAIN, WHOLE, on every
 * event that could change it, rather than patched from each event's payload.
 * A call holds a handful of people, and one list rebuilt from
 * `getAllUser()` cannot drift from what Zoom holds the way a list kept in
 * step with partial updates can.
 */
import type { Participant, VideoPlayer } from "@zoom/videosdk";

type Zoom = typeof import("@zoom/videosdk");
type Client = ReturnType<Zoom["default"]["createClient"]>;
type Stream = ReturnType<Client["getMediaStream"]>;

/** What the server signs for one person in one workspace's call. */
export type Ticket = { topic: string; signature: string };

/** Somebody in the call, as the panel draws them. */
export type Person = {
  /** Zoom's id for them in this call: what {@link Call.render} takes. */
  id: number;
  /** The name they joined with. */
  name: string;
  /** Whether their camera is on. */
  video: boolean;
  /** Not heard: muted, or not connected to audio at all. */
  muted: boolean;
  /** Whether this is the person using this page. */
  self: boolean;
};

/**
 * Where a {@link Call} is: `failed` after a refusal, a lost join, or Zoom
 * ending the call, with {@link Call.failure} saying which.
 */
export type Phase = "idle" | "joining" | "joined" | "failed";

/** The events after which who is here, and what they show, is read again. */
const CHANGES = ["user-added", "user-removed", "user-updated", "peer-video-state-change"] as const;

/** Said when Zoom closes a call nobody here left. */
export const ENDED_MESSAGE = "The call ended.";

/**
 * A reason, in words.
 *
 * The server refuses with `{ detail }` (as an `ApiError`'s body), and Zoom
 * rejects with `{ type, reason, errorCode }` rather than an `Error`.
 */
export const said = (reason: unknown): string => {
  const shaped = reason as { body?: { detail?: unknown }; reason?: unknown; type?: unknown } | null;
  if (typeof shaped?.body?.detail === "string") return shaped.body.detail;
  if (reason instanceof Error) return reason.message;
  if (typeof shaped?.reason === "string" && shaped.reason) return shaped.reason;
  if (typeof shaped?.type === "string") return shaped.type;
  return String(reason);
};

/**
 * One person's side of a workspace's call: join, leave, microphone and
 * camera, and who is here. Reactive, for `Call.svelte`. Never throws: what
 * goes wrong is in {@link Call.failure} or {@link Call.notice}.
 *
 * @example
 * const call = new Call(() => request("callToken", "query", { workspace }));
 * await call.join("Ada"); // call.phase is "joined", or "failed" with call.failure
 */
export class Call {
  phase = $state<Phase>("idle");
  /** Why the last attempt failed, or why the call ended. */
  failure = $state<string>();
  /** A problem that leaves the call up, like a camera that would not start. */
  notice = $state<string>();
  /** Everybody in the call, this person first. */
  people = $state<Person[]>([]);
  /** Whether this person is heard. */
  microphone = $state(false);
  /** Whether this person's camera is on. */
  camera = $state(false);

  #ticket: () => Promise<Ticket>;
  #load: () => Promise<Zoom>;
  #zoom?: Zoom;
  #client?: Client;
  #stream?: Stream;
  /** Which join is current, so one overtaken by a leave stops where it is. */
  #attempt = 0;
  /**
   * The last client being let go of: left, then destroyed.
   *
   * NOBODY WAITS FOR IT BUT THE NEXT JOIN. Zoom can take its time over both
   * (a refused join was seen taking seconds to destroy), and a panel that
   * said "Joining…" beside Zoom's refusal, or stayed in a call after Leave,
   * until it finished would be telling the person something untrue. Zoom
   * keeps one client to a page, though, so a new one waits for the old one
   * to go -- for `patience` at most, so a destroy that never settles cannot
   * keep anybody out.
   */
  #lettingGo: Promise<void> = Promise.resolve();
  #patience: number;

  /**
   * @param ticket asks the server to sign this person into this workspace's call; a rejection is the refusal shown
   * @param load loads the Zoom SDK; a test passes a fake
   * @param patience how long, in ms, a join waits for the previous client to be let go of
   */
  constructor(
    ticket: () => Promise<Ticket>,
    load: () => Promise<Zoom> = () => import("@zoom/videosdk"),
    patience = 5000,
  ) {
    this.#ticket = ticket;
    this.#load = load;
    this.#patience = patience;
  }

  /**
   * Join as `name` (trimmed): ticket, SDK, then Zoom. Starts muted, with the
   * camera off. Does nothing while joining or joined; a {@link leave} before
   * it finishes stops it where it is.
   */
  join = async (name: string) => {
    if (this.phase === "joining" || this.phase === "joined") return;
    const attempt = ++this.#attempt;
    const current = () => attempt === this.#attempt;
    this.phase = "joining";
    this.failure = undefined;
    this.notice = undefined;
    try {
      const { topic, signature } = await this.#ticket();
      if (!current()) return;
      const zoom = (this.#zoom ??= await this.#load());
      await Promise.race([
        this.#lettingGo,
        new Promise((resolve) => setTimeout(resolve, this.#patience)),
      ]);
      if (!current()) return;
      const client = zoom.default.createClient();
      this.#client = client;
      for (const change of CHANGES) client.on(change, this.#seen);
      client.on("connection-change", this.#changed);
      await client.init("en-US", "Global", {
        patchJsMedia: true,
        leaveOnPageUnload: true,
        // Without cross-origin isolation, which this app does not ask for,
        // Zoom draws one video unless told it may draw a few.
        enforceMultipleVideos: true,
      });
      if (!current()) return;
      await client.join(topic, signature, name.trim());
      if (!current()) {
        // Left while Zoom was still letting them in: now they are in, so
        // they leave, rather than stay connected to a call nothing shows.
        client.leave().catch(() => {});
        return;
      }
      const stream = client.getMediaStream();
      this.#stream = stream;
      try {
        // Joined muted: hearing others needs audio, but being heard should
        // be a choice somebody makes.
        await stream.startAudio({ mute: true });
      } catch (reason) {
        this.notice = `Audio could not start: ${said(reason)}`;
      }
      if (!current()) return;
      this.phase = "joined";
      this.#seen();
    } catch (reason) {
      if (!current()) return;
      this.failure = said(reason);
      this.phase = "failed";
      this.#dispose();
    }
  };

  /** Settles once the client is let go of; the call is left before that. */
  leave = async () => {
    this.#attempt++;
    this.#dispose(true);
    this.phase = "idle";
    this.failure = undefined;
    this.notice = undefined;
    await this.#lettingGo;
  };

  /** Mute or unmute. A failure leaves the call up and is said in {@link notice}. */
  toggleMicrophone = async () => {
    const stream = this.#stream;
    if (!stream) return;
    try {
      if (stream.isAudioMuted()) await stream.unmuteAudio();
      else await stream.muteAudio();
      this.notice = undefined;
    } catch (reason) {
      this.notice = `The microphone could not be switched: ${said(reason)}`;
    }
    this.microphone = !stream.isAudioMuted();
    this.#seen();
  };

  /** Start or stop the camera. A failure leaves the call up and is said in {@link notice}. */
  toggleCamera = async () => {
    const stream = this.#stream;
    if (!stream) return;
    try {
      if (stream.isCapturingVideo()) await stream.stopVideo();
      else await stream.startVideo();
      this.notice = undefined;
    } catch (reason) {
      this.notice = `The camera could not be switched: ${said(reason)}`;
    }
    this.camera = stream.isCapturingVideo();
    this.#seen();
  };

  /**
   * An attachment for a `<video-player>`: draws `id`'s video in it while it
   * is on the page. The element must be inside a `<video-player-container>`.
   */
  render = (id: number) => (node: Element) => {
    const stream = this.#stream;
    const zoom = this.#zoom;
    if (!stream || !zoom) return;
    const player = node as VideoPlayer;
    stream.attachVideo(id, zoom.VideoQuality.Video_360P, player).catch(() => {});
    return () => {
      stream.detachVideo(id, player).catch(() => {});
    };
  };

  #seen = () => {
    const client = this.#client;
    if (!client || this.phase !== "joined") return;
    const me = client.getCurrentUserInfo()?.userId;
    this.people = client
      .getAllUser()
      .map((person: Participant) => ({
        id: person.userId,
        name: person.displayName,
        video: person.bVideoOn,
        muted: person.muted ?? true,
        self: person.userId === me,
      }))
      .sort((a, b) => Number(b.self) - Number(a.self));
    this.microphone = !(this.people.find((person) => person.self)?.muted ?? true);
  };

  #changed = ({ state }: { state: string }) => {
    if (state !== "Closed" || this.phase !== "joined") return;
    this.#attempt++;
    this.#dispose();
    this.phase = "failed";
    this.failure = ENDED_MESSAGE;
  };

  /** Forget the client now, and let Zoom go of it in its own time. */
  #dispose(leaving = false) {
    const client = this.#client;
    this.#client = undefined;
    this.#stream = undefined;
    this.people = [];
    this.microphone = false;
    this.camera = false;
    if (!client) return;
    for (const change of CHANGES) client.off(change, this.#seen);
    client.off("connection-change", this.#changed);
    const zoom = this.#zoom;
    const before = this.#lettingGo;
    this.#lettingGo = (async () => {
      await before;
      // Leaving a call that has already gone is still leaving it.
      if (leaving) await client.leave().catch(() => {});
      await zoom?.default.destroyClient().catch(() => {});
    })();
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. The Zoom they talk to is a fake: see
// `zoom.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  audioThatWillNotStart,
  comingAndGoing,
  endedByZoom,
  joining,
  leaving,
  leavingWhileJoining,
  microphoneAndCamera,
  refusedByTheServer,
  refusedByZoom,
  rendering,
  stuckLettingGo,
} from "./zoom.harness";

declare namespace VideoCall {
  /** joining asks the server, then Zoom, and starts muted, with nobody but you */
  export type Joining = Expect<
    Invoke<typeof joining, []>,
    "=",
    {
      phase: "joined";
      asked: ["ticket", "load", "init", "join"];
      joinedAs: ["TOPIC", "SIGNED", "Ada"];
      assets: "Global";
      startedMuted: true;
      people: ["Ada (you)"];
      microphone: false;
    }
  >;

  /** others arriving, showing video and leaving are all seen, you first */
  export type ComingAndGoing = Expect<
    Invoke<typeof comingAndGoing, []>,
    "=",
    [["Ada (you)", "Grace (video)", "Alan"], ["Ada (you)", "Grace"]]
  >;

  /** a refusal from the server is said in its words, and the SDK is never loaded */
  export type RefusedByTheServer = Expect<
    Invoke<typeof refusedByTheServer, []>,
    "=",
    { phase: "failed"; failure: "Only a shared workspace has a call. Share it first."; loaded: false }
  >;

  /** a refusal from Zoom is said in its words, and the client is let go */
  export type RefusedByZoom = Expect<
    Invoke<typeof refusedByZoom, []>,
    "=",
    { phase: "failed"; failure: "Invalid signature"; destroyed: 1; listening: 0 }
  >;

  /** leaving lets the client go, and joining again makes a new one */
  export type Leaving = Expect<
    Invoke<typeof leaving, []>,
    "=",
    { afterLeaving: "idle"; destroyed: 1; listening: 0; people: 0; rejoined: "joined"; clients: 2 }
  >;

  /** leaving before a join finishes stops it there */
  export type LeavingWhileJoining = Expect<
    Invoke<typeof leavingWhileJoining, []>,
    "=",
    { phase: "idle"; people: 0; leftBefore: 1; leftTheLateJoin: true }
  >;

  /** a destroy that never settles neither holds up what the panel says nor keeps the next join out */
  export type StuckLettingGo = Expect<
    Invoke<typeof stuckLettingGo, []>,
    "=",
    { refused: "failed"; left: "idle"; rejoined: "failed"; joins: 2 }
  >;

  /** Zoom ending the call says so */
  export type EndedByZoom = Expect<
    Invoke<typeof endedByZoom, []>,
    "=",
    { phase: "failed"; failure: "The call ended."; destroyed: 1 }
  >;

  /** the microphone and camera switch, and you are seen as they are */
  export type MicrophoneAndCamera = Expect<
    Invoke<typeof microphoneAndCamera, []>,
    "=",
    { unmuted: true; muted: false; cameraOn: true; seenWithVideo: true; cameraOff: false }
  >;

  /** audio that will not start leaves the call up, muted, and says why */
  export type AudioThatWillNotStart = Expect<
    Invoke<typeof audioThatWillNotStart, []>,
    "=",
    {
      phase: "joined";
      notice: "Audio could not start: Microphone permission denied";
      people: ["Ada (you)"];
      microphone: false;
    }
  >;

  /** a video is drawn into its player while the player is on the page */
  export type Rendering = Expect<Invoke<typeof rendering, []>, "=", { attached: [[2, 2]]; detached: [2] }>;
}
