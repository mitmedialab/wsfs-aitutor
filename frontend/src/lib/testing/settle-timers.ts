/**
 * Set up before every file of component tests (`vite.config.ts`): once a
 * file's tests are done, wait for the timers their last unmount started,
 * before Vitest takes the file's DOM away.
 *
 * bits-ui gives the page back its scrolling 24ms after its last dialog
 * closes (`body-scroll-lock`). A file whose last test closes a dialog, on a
 * busy machine, could otherwise lose its jsdom first, and the timer then
 * throws "document is not defined", which fails the whole run. A timer set
 * for later fires after every shorter one set before it, however busy.
 */
import { afterAll } from "vitest";

afterAll(() => new Promise<void>((settled) => setTimeout(settled, 50)));
