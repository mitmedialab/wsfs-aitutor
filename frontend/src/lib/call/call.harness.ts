/**
 * A Zoom that answers in memory, and what `call.svelte.ts`'s tests call.
 * Imported by `call.svelte.ts` as a type only, and by `Call.svelte`'s tests.
 *
 * It keeps only what the call uses: who is here, whether each is heard and
 * shows video, and which players videos are drawn into. Nothing is sent
 * anywhere.
 */
import { Call, type Ticket } from "./call.svelte";

type Zoom = typeof import("@zoom/videosdk");
type Listener = (payload: any) => void;

type User = { userId: number; displayName: string; bVideoOn: boolean; muted?: boolean };

export class FakeStream {
  attached: [number, number][] = [];
  detached: number[] = [];
  capturing = false;
  audio = false;
  startedMuted?: boolean;

  constructor(private client: FakeClient) {}

  #self = () => this.client.users.find((user) => user.userId === this.client.me)!;

  startAudio = async (options?: { mute?: boolean }) => {
    if (this.client.audioFails) throw this.client.audioFails;
    this.audio = true;
    this.startedMuted = options?.mute ?? false;
    this.#self().muted = this.startedMuted;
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
    this.capturing = true;
    this.#self().bVideoOn = true;
    this.client.emit("user-updated", [{ userId: this.client.me }]);
  };
  stopVideo = async () => {
    this.capturing = false;
    this.#self().bVideoOn = false;
    this.client.emit("user-updated", [{ userId: this.client.me }]);
  };
  isCapturingVideo = () => this.capturing;
  attachVideo = async (userId: number, quality: number, element: unknown) => {
    this.attached.push([userId, quality]);
    return element;
  };
  detachVideo = async (userId: number) => {
    this.detached.push(userId);
    return [];
  };
}

export class FakeClient {
  me = 1;
  users: User[] = [];
  listeners = new Map<string, Set<Listener>>();
  initArgs?: unknown[];
  joinedAs?: [string, string, string];
  /** Set to make `join` reject with it, as Zoom does. */
  joinFails?: unknown;
  /** Set to make `startAudio` reject with it. */
  audioFails?: unknown;
  /** Set to hold `join` until it is resolved. */
  holdJoin?: Promise<void>;
  stream = new FakeStream(this);

  constructor(private asked: string[]) {}

  init = async (...args: unknown[]) => {
    this.asked.push("init");
    this.initArgs = args;
  };
  join = async (topic: string, signature: string, name: string) => {
    this.asked.push("join");
    await this.holdJoin;
    if (this.joinFails) throw this.joinFails;
    this.joinedAs = [topic, signature, name];
    this.users = [{ userId: this.me, displayName: name, bVideoOn: false }];
  };
  /** How many times this client was asked to leave. */
  left = 0;
  leave = async () => {
    this.left++;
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
  listening = () => [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0);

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
) => {
  const asked: string[] = [];
  const clients: FakeClient[] = [];
  let destroyed = 0;
  let loaded = false;
  const zoom = {
    default: {
      createClient: () => {
        const client = new FakeClient(asked);
        prepare(client);
        clients.push(client);
        return client;
      },
      destroyClient: async () => {
        destroyed++;
      },
    },
    VideoQuality: { Video_360P: 2 },
  } as unknown as Zoom;
  const call = new Call(
    async () => {
      asked.push("ticket");
      return ticket();
    },
    async () => {
      asked.push("load");
      loaded = true;
      return zoom;
    },
  );
  return {
    call,
    asked,
    client: () => clients.at(-1)!,
    clients: () => clients.length,
    destroyed: () => destroyed,
    loaded: () => loaded,
  };
};

const names = (call: Call) =>
  call.people.map(
    ({ name, self, video }) => `${name}${self ? " (you)" : ""}${video && !self ? " (video)" : ""}`,
  );

export const joining = async () => {
  const { call, asked, client } = fake();
  await call.join("  Ada ");
  return {
    phase: call.phase,
    asked,
    joinedAs: client().joinedAs,
    assets: client().initArgs?.[1],
    startedMuted: client().stream.startedMuted,
    people: names(call),
    microphone: call.microphone,
  };
};

export const comingAndGoing = async () => {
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

export const refusedByTheServer = async () => {
  const { call, loaded } = fake(async () => {
    throw { body: { detail: "Only a shared workspace has a call. Share it first." } };
  });
  await call.join("Ada");
  return { phase: call.phase, failure: call.failure, loaded: loaded() };
};

export const refusedByZoom = async () => {
  const { call, client, destroyed } = fake(undefined, (client) => {
    client.joinFails = { type: "INVALID_PARAMETERS", reason: "Invalid signature", errorCode: 200 };
  });
  await call.join("Ada");
  return { phase: call.phase, failure: call.failure, destroyed: destroyed(), listening: client().listening() };
};

export const leaving = async () => {
  const { call, client, clients, destroyed } = fake();
  await call.join("Ada");
  const first = client();
  first.arrive(2, "Grace");
  await call.leave();
  const afterLeaving = {
    afterLeaving: call.phase,
    destroyed: destroyed(),
    listening: first.listening(),
    people: call.people.length,
  };
  await call.join("Ada");
  return { ...afterLeaving, rejoined: call.phase, clients: clients() };
};

export const leavingWhileJoining = async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const { call, asked, client } = fake(undefined, (client) => {
    client.holdJoin = held;
  });
  const joining = call.join("Ada");
  while (!asked.includes("join")) await new Promise((resolve) => setTimeout(resolve, 0));
  await call.leave();
  const leftBefore = client().left;
  release();
  await joining;
  await Promise.resolve();
  return { phase: call.phase, people: call.people.length, leftBefore, leftTheLateJoin: client().left > leftBefore };
};

export const endedByZoom = async () => {
  const { call, client, destroyed } = fake();
  await call.join("Ada");
  client().emit("connection-change", { state: "Closed" });
  await Promise.resolve();
  return { phase: call.phase, failure: call.failure, destroyed: destroyed() };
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

export const rendering = async () => {
  const { call, client } = fake();
  await call.join("Ada");
  client().arrive(2, "Grace", true);
  const stop = call.render(2)(document.createElement("video-player"));
  stop?.();
  await Promise.resolve();
  return { attached: client().stream.attached, detached: client().stream.detached };
};
