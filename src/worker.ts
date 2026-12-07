/**
 * Worker entry point. Only the default export lives here: workerd treats every named export of the
 * main module as an entrypoint, so constants and helpers stay in src/app.ts.
 */
import app from "./app.js";

export type { Env } from "./auth.js";
export default app;
