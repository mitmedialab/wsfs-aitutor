/**
 * The platform admin on the admin page, with every panel.
 *
 * What you can try: New course, Add people to a course, New activity, Copy
 * an activity. Recorded as `admin-sets-up-a-course`.
 *
 *   tour/demo.sh state admin
 */
import { signInLink } from "../lib/api.mjs";
import { ADMIN, ensureWorld, say } from "../lib/world.mjs";

await ensureWorld();
say(`${ADMIN}, the development seed's platform admin:`, [["the admin page", signInLink(ADMIN, "/admin")]]);
