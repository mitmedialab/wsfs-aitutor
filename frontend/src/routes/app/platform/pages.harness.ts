/** What the platform pages' tests compare them with: what the tutor is told, the settings, and the Python kernel's packages. */
import supported from "$lib/kernels/python/pyodide/supported-packages";
import settings from "../../../../../backend/database/models/course.py?raw";
import toldToTheTutor from "../../../../../backend/llms/tutor/surroundings.py?raw";
import platform from "./platform.md?raw";
import tutor from "./tutor.md?raw";

export { platform, settings, toldToTheTutor, tutor };

/** The packages a Python run loads by itself, in lower case. */
export const packages = [...supported].map((name) => name.toLowerCase());

export const NEED_ONLY_AN_IMPORT = ["numpy", "pandas", "scipy", "scikit-learn", "matplotlib", "sympy", "pytest"];
export const NOT_AVAILABLE = ["flask", "torch", "tensorflow", "tkinter", "turtle"];
export const LIMITS = ["subprocess", "threads", "pygame", "requests", "micropip", "32 bits", "include_str!", ".md"];
export const SETTINGS = ["never", "offer", "offer_or_apply", "runs_code", "notes", "changes"];
