/**
 * A Zoom that answers in memory, and what `zoom.svelte.ts`'s tests call.
 * Imported by `zoom.svelte.ts` as a type only, and by `Call.svelte`'s tests.
 *
 * It keeps only what the call uses: who is here, whether each is heard and
 * shows video, and which players videos are drawn into. Nothing is sent
 * anywhere.
 */
import { Call, type Ticket } from "./zoom.svelte";

export { sleep } from "$lib/harness";

type Zoom = typeof import("@zoom/videosdk");
type Listener = (payload: any) => void;

type User = { userId: number; displayName: string; bVideoOn: boolean; muted?: boolean };

export class FakeStream {
  attachedVideos: [number, number][] = [];
  detachedVideos: number[] = [];
  isCapturing = false;
  audio = false;
  wasStartedMuted?: boolean;

  constructor(private client: FakeClient) {}

  #self = () => this.client.users.find((user) => user.userId === this.client.me)!;

  startAudio = async (options?: { mute?: boolean }) => {
    if (this.client.audioError) throw this.client.audioError;
    this.audio = true;
    this.wasStartedMuted = options?.mute ?? false;
    this.#self().muted = this.wasStartedMuted;
    this.client.emit("user-updated", [{ userId: this.client.me }]);
  };
  muteAudio = async () => {
    this.#self().muted = true;
    this.client.emit("user-updated", [{ userId: this.client.me }]);
  };
  unmuteAudio = async () => {
    this.#self().muted = false;
    this.client.emit("user-updated", [{ userId: this.client.me }]);
  };
  isAudioMuted = () => this.#self().muted ?? true;
  startVideo = async () => {
    this.isCapturing = true;
    this.#self().bVideoOn = true;
    this.client.emit("user-updated", [{ userId: this.client.me }]);
  };
  stopVideo = async () => {
    this.isCapturing = false;
    this.#self().bVideoOn = false;
    this.client.emit("user-updated", [{ userId: this.client.me }]);
  };
  isCapturingVideo = () => this.isCapturing;
  attachVideo = async (userId: number, quality: number, element: unknown) => {
    this.attachedVideos.push([userId, quality]);
    return element;
  };
  detachVideo = async (userId: number) => {
    this.detachedVideos.push(userId);
    return [];
  };
}

export class FakeClient {
  me = 1;
  users: User[] = [];
  listeners = new Map<string, Set<Listener>>();
  initArgs?: unknown[];
  joinArgs?: [string, string, string];
  /** Set to make `join` reject with it, as Zoom does. */
  joinError?: unknown;
  /** Set to make `startAudio` reject with it. */
  audioError?: unknown;
  /** Set to hold `join` until it is resolved. */
  joinGate?: Promise<void>;
  stream = new FakeStream(this);

  constructor(private requests: string[]) {}

  init = async (...args: unknown[]) => {
    this.requests.push("init");
    this.initArgs = args;
  };
  join = async (topic: string, signature: string, name: string) => {
    this.requests.push("join");
    await this.joinGate;
    if (this.joinError) throw this.joinError;
    this.joinArgs = [topic, signature, name];
    this.users = [{ userId: this.me, displayName: name, bVideoOn: false }];
  };
  /** How many times this client was asked to leave. */
  leaveCount = 0;
  leave = async () => {
    this.leaveCount++;
    this.emit("connection-change", { state: "Closed" });
  };
  getMediaStream = () => this.stream;
  getAllUser = () => this.users.map((user) => ({ ...user }));
  getCurrentUserInfo = () => this.users.find((user) => user.userId === this.me);
  on = (event: string, listener: Listener) => {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  };
  off = (event: string, listener: Listener) => {
    this.listeners.get(event)?.delete(listener);
  };
  emit = (event: string, payload: unknown) => {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(payload);
  };
  countListeners = () => [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0);

  arrive = (userId: number, displayName: string, video = false) => {
    this.users.push({ userId, displayName, bVideoOn: video, muted: true });
    this.emit("user-added", [{ userId }]);
  };
  depart = (userId: number) => {
    this.users = this.users.filter((user) => user.userId !== userId);
    this.emit("user-removed", [{ userId }]);
  };
  showVideo = (userId: number, on: boolean) => {
    this.users.find((user) => user.userId === userId)!.bVideoOn = on;
    this.emit("peer-video-state-change", { action: on ? "Start" : "Stop", userId });
  };
}

/** A call against a fake Zoom, with what it was asked and what it made. */
export const fake = (
  ticket: () => Promise<Ticket> = async () => ({ topic: "TOPIC", signature: "SIGNED" }),
  /** Done to each client as it is made, before the call uses it. */
  prepare: (client: FakeClient) => void = () => {},
  /** What Zoom's `destroyClient` does; by default, settles at once. */
  destroy: () => Promise<void> = async () => {},
  patience = 5000,
) => {
  const requests: string[] = [];
  const clients: FakeClient[] = [];
  let destroyCount = 0;
  let isLoaded = false;
  const zoom = {
    default: {
      createClient: () => {
        const client = new FakeClient(requests);
        prepare(client);
        clients.push(client);
        return client;
      },
      destroyClient: () => {
        destroyCount++;
        return destroy();
      },
    },
    VideoQuality: { Video_360P: 2 },
  } as unknown as Zoom;
  const call = new Call(
    async () => {
      requests.push("ticket");
      return ticket();
    },
    async () => {
      requests.push("load");
      isLoaded = true;
      return zoom;
    },
    patience,
  );
  return {
    call,
    requests,
    client: () => clients.at(-1)!,
    clients: () => clients.length,
    destroyCount: () => destroyCount,
    isLoaded: () => isLoaded,
  };
};

const names = (call: Call) =>
  call.people.map(
    ({ name, self, video }) => `${name}${self ? " (you)" : ""}${video && !self ? " (video)" : ""}`,
  );

export const joinAsAda = async () => {
  const { call, requests, client } = fake();
  await call.join("  Ada ");
  return {
    phase: call.phase,
    requests,
    joinArgs: client().joinArgs,
    assets: client().initArgs?.[1],
    wasStartedMuted: client().stream.wasStartedMuted,
    people: names(call),
    microphone: call.microphone,
  };
};

export const comeAndGo = async () => {
  const { call, client } = fake();
  await call.join("Ada");
  client().arrive(2, "Grace");
  client().showVideo(2, true);
  client().arrive(3, "Alan");
  const all = names(call);
  client().depart(3);
  client().showVideo(2, false);
  return [all, names(call)];
};

export const joinWithServerRefusal = async () => {
  const { call, isLoaded } = fake(async () => {
    throw { body: { detail: "Only a shared workspace has a call. Share it first." } };
  });
  await call.join("Ada");
  return { phase: call.phase, failure: call.failure, isLoaded: isLoaded() };
};

/** Lets whatever a call started without waiting for finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const REFUSAL = { type: "INVALID_PARAMETERS", reason: "Invalid signature", errorCode: 200 };

export const joinWithZoomRefusal = async () => {
  const { call, client, destroyCount } = fake(undefined, (client) => {
    client.joinError = REFUSAL;
  });
  await call.join("Ada");
  await settle();
  return { phase: call.phase, failure: call.failure, destroyCount: destroyCount(), listenerCount: client().countListeners() };
};

export const leaveAndRejoin = async () => {
  const { call, client, clients, destroyCount } = fake();
  await call.join("Ada");
  const first = client();
  first.arrive(2, "Grace");
  await call.leave();
  const stateAfterLeave = {
    phaseAfterLeave: call.phase,
    destroyCount: destroyCount(),
    listenerCount: first.countListeners(),
    people: call.people.length,
  };
  await call.join("Ada");
  return { ...stateAfterLeave, rejoinPhase: call.phase, clients: clients() };
};

export const leaveWhileJoining = async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { call, requests, client } = fake(undefined, (client) => {
    client.joinGate = gate;
  });
  const pendingJoin = call.join("Ada");
  while (!requests.includes("join")) await new Promise((resolve) => setTimeout(resolve, 0));
  await call.leave();
  const leavesBefore = client().leaveCount;
  release();
  await pendingJoin;
  await Promise.resolve();
  return { phase: call.phase, people: call.people.length, leavesBefore, hasLeftTheLateJoin: client().leaveCount > leavesBefore };
};

export const leaveWithoutSettling = async () => {
  const { call, requests } = fake(
    undefined,
    (client) => {
      client.joinError = REFUSAL;
    },
    () => new Promise<void>(() => {}),
    20,
  );
  await call.join("Ada");
  const phase = call.phase;
  call.leave(); // never settles: the destroy it waits for does not
  const leavePhase = call.phase;
  await call.join("Ada");
  return { refusalPhase: phase, leavePhase, rejoinPhase: call.phase, joins: requests.filter((step) => step === "join").length };
};

export const endCallFromZoom = async () => {
  const { call, client, destroyCount } = fake();
  await call.join("Ada");
  client().emit("connection-change", { state: "Closed" });
  await settle();
  return { phase: call.phase, failure: call.failure, destroyCount: destroyCount() };
};

export const microphoneAndCamera = async () => {
  const { call } = fake();
  await call.join("Ada");
  await call.toggleMicrophone();
  const unmuted = call.microphone;
  await call.toggleMicrophone();
  const muted = call.microphone;
  await call.toggleCamera();
  const cameraOn = call.camera;
  const seenWithVideo = call.people.find((person) => person.self)!.video;
  await call.toggleCamera();
  return { unmuted, muted, cameraOn, seenWithVideo, cameraOff: call.camera };
};

/** Audio that will not start: Zoom rejects `startAudio`, as it does when the microphone is refused. */
export const audioThatWillNotStart = async () => {
  const { call } = fake(undefined, (client) => {
    client.audioError = { type: "INVALID_OPERATION", reason: "Microphone permission denied" };
  });
  await call.join("Ada");
  return { phase: call.phase, notice: call.notice ?? null, people: names(call), microphone: call.microphone };
};

export const renderVideo = async () => {
  const { call, client } = fake();
  await call.join("Ada");
  client().arrive(2, "Grace", true);
  const stop = call.render(2)(document.createElement("video-player"));
  stop?.();
  await Promise.resolve();
  return { attachedVideos: client().stream.attachedVideos, detachedVideos: client().stream.detachedVideos };
};
