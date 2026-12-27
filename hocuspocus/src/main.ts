/** `node src/main.ts`. See README.md for what is set. */
import { serve } from "./server.ts";

const read = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
};

const service = await serve({
  port: Number(process.env.PORT || 1234),
  secret: read("HOCUSPOCUS_SECRET"),
  backendUrl: read("BACKEND_URL"),
});
console.log(`listening on ${service.port}`);

// One document's trouble is not everybody's.
process.on("unhandledRejection", (problem) => console.error("not caught:", problem));

const stop = async () => {
  const lost = await service.stop();
  for (const room of lost) console.error(`${room}: NOT STORED before the end. Browsers that have it open bring it back.`);
  process.exit(lost.length === 0 ? 0 : 1);
};
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void stop());
