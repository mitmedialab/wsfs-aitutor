/**
 * What the backend gives a browser to join one room with (`GET
 * /collaboration/token`): who they are and whether they may type, signed with
 * the secret both services have. Read here without asking the backend, so a
 * browser can join again while that restarts.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type Pass = { room: string; user: string; write: boolean; exp: number };

const sign = (secret: string, said: string) => createHmac("sha256", secret).update(said).digest("base64url");

export const isSame = (one: string, other: string): boolean => {
  const [a, b] = [Buffer.from(one), Buffer.from(other)];
  return a.length === b.length && timingSafeEqual(a, b);
};

export const makeToken = (secret: string, pass: Pass): string => {
  const said = Buffer.from(JSON.stringify(pass)).toString("base64url");
  return `${said}.${sign(secret, said)}`;
};

/** Whom `token` lets into `room`, if anybody. */
export const readToken = (secret: string, token: string, room: string): Pass | undefined => {
  const [said = "", signature = ""] = token.split(".");
  if (!isSame(signature, sign(secret, said))) return undefined;
  const pass = JSON.parse(Buffer.from(said, "base64url").toString()) as Pass;
  return pass.room === room && pass.exp * 1000 > Date.now() ? pass : undefined;
};
