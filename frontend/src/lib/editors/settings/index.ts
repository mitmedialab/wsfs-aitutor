/**
 * The files the app acts on, open as forms: a file at a workspace's root that
 * the workspace's watched list names with a JSON Schema. See `README.md`.
 */
export { default as SettingsView } from "./SettingsView.svelte";
export { WatchedFiles, atRoot, watchedFiles, type FormFile } from "./watched.svelte";
