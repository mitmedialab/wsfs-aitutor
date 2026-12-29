/**
 * A dump of the stack's database, put back a minute later, and the later one put
 * back in its turn: for the checks of what a backup that is put back lacks.
 * Nothing else may use the stack meanwhile, for whatever it saved would be gone.
 */
import { container, docker } from "./people.mjs";

if (!process.env.DEV_ID) throw new Error("say which stack: DEV_ID=<id>, never the one without a name");
const DB = container("db");
const admin = (sql) => docker("exec", DB, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "template1", "-Atc", sql).trim();

/** Dump the database, and read the dump into one beside it. */
export const dump = () =>
  docker("exec", DB, "sh", "-c", "dropdb -U postgres --if-exists earlier && pg_dump -Fc -U postgres postgres -f /tmp/earlier.dump && createdb -U postgres -T template0 earlier && pg_restore -U postgres -d earlier /tmp/earlier.dump && rm /tmp/earlier.dump");

/** `name` becomes the database that the stack uses, which is called `kept` from then on. Nobody may be connected in between. */
const swap = (name, kept) => {
  admin("ALTER DATABASE postgres ALLOW_CONNECTIONS false");
  admin("SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = 'postgres'");
  for (let tries = 1; ; tries++)
    try {
      admin(`ALTER DATABASE postgres RENAME TO ${kept}`);
      break;
    } catch (reason) {
      if (tries === 20) throw reason;
    }
  admin(`ALTER DATABASE ${name} RENAME TO postgres`);
  admin("ALTER DATABASE postgres ALLOW_CONNECTIONS true");
};

let isPutBack = false;
/** The stack goes on with what was dumped. The backend has to be stopped. */
export const putBack = () => {
  swap("earlier", "present");
  isPutBack = true;
};

/** The stack has its own database again, and both services run. */
export const tidyUp = () => {
  const services = [container("backend"), container("hocuspocus")];
  if (isPutBack) {
    for (const one of services) docker("stop", one);
    swap("present", "earlier");
    isPutBack = false;
  }
  for (const one of services) docker("start", one);
  admin("DROP DATABASE IF EXISTS earlier");
};
