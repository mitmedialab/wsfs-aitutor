// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
	namespace App {
		// interface Error {}
		// interface Locals {}
		// interface PageData {}
		// interface PageState {}
		// interface Platform {}
	}

	/**
	 * How far the page has got, for the loading screen that is already on top
	 * of it.
	 *
	 * DECLARED RATHER THAN CAST AT EACH CALL, so that a stage name with a typo
	 * in it is a build error instead of a line that silently says nothing. The
	 * keys have to match `STAGES` in `app.html`, which is where the copy lives
	 * -- it is on screen before any module could be loaded to hold it.
	 *
	 * OPTIONAL, because the element only exists in the real document: a test
	 * rendering the route by itself has no `app.html` and no spinner, and
	 * should not need one.
	 */
	type Stage =
		| "starting"
		| "identity"
		| "workspace"
		| "files"
		| "connecting";

	interface Window {
		__starting?: {
			/** Say where the page has got to. */
			at(stage: Stage): void;
			/** Take the loading screen down. Safe to call more than once. */
			done(): void;
		};
	}
}

export {};
