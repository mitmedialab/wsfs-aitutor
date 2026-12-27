/** Where this deployment's Hocuspocus server is, turned into the `Enter` a room asks for. */
import { request, signedInAs } from "$lib/api";

import { keepCopiesFor } from "../collaborator";
import type { Enter } from "../room.svelte";

/** Beside the app itself, unless the backend says that it is elsewhere. */
const besideThisPage = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/collaboration`;

export const collaboration = async (): Promise<Enter> => {
  const { url } = await request("collaborationToken", "query", {});
  // Before any file opens: another person's copy would be saved as this one's typing.
  keepCopiesFor(signedInAs());
  const { hocuspocus } = await import("./hocuspocus");
  return hocuspocus({
    url: url ?? besideThisPage(),
    token: async (room) => (await request("collaborationToken", "query", { room })).token ?? "",
  });
};
