/**
 * Which service carries the shared documents, as this deployment chose it
 * (`COLLABORATION` on the backend), turned into the `Enter` a room asks for.
 *
 * The backend answers `GET /collaboration/token` with its choice; each
 * service's module is loaded only when chosen, so a deployment on Y-Sweet
 * ships no Liveblocks code to the browser, and the other way round.
 */
import { openedUnder, request, signedInAs } from "$lib/api";

import { keepCopiesOf } from "../collaborator";
import type { Enter } from "../room.svelte";

export type Collaboration = "none" | "y-sweet" | "liveblocks";

const token = (room: string) => request("collaborationToken", "query", { room });

export const collaboration = async (): Promise<{ kind: Collaboration; enter: Enter }> => {
  const { provider: kind, generation } = await request("collaborationToken", "query", {});
  // Before any file opens: a copy of a room from another generation would be
  // merged into this one's twice over, and another person's would be handed over
  // as this one's typing (see `keepCopiesOf`).
  keepCopiesOf(generation, signedInAs());
  openedUnder(generation);
  switch (kind) {
    case "y-sweet": {
      const { ysweet } = await import("./ysweet");
      return {
        kind,
        enter: ysweet({
          token: async (room) => {
            const { client_token } = await token(room);
            if (!client_token) throw new Error("No Y-Sweet token for this room");
            return client_token as never;
          },
        }),
      };
    }
    case "liveblocks": {
      const { liveblocks } = await import("./liveblocks");
      return {
        kind,
        enter: liveblocks({
          token: async (room) => {
            const answer = await token(room);
            if (!answer.token) throw new Error("No Liveblocks token for this room");
            return { token: answer.token };
          },
        }),
      };
    }
    case "none":
    default: {
      const { local } = await import("./local");
      return {
        kind: "none",
        enter: local({
          read: (room, since) => request("collaborationRoomRead", "query", { room, since }),
          send: (room, update) => request("collaborationRoomSend", "body", { room, update }),
          watch: (rooms) => {
            const call = request("collaborationRoomsWatch", "body", { rooms });
            return Object.assign(
              call.then((answer) => answer.rooms),
              { cancel: call.cancel },
            );
          },
        }),
      };
    }
  }
};
