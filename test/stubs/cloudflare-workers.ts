/** Node stand-in for the `cloudflare:workers` module (vitest alias). Only what the libraries import. */
export class WorkerEntrypoint<Env = unknown> {
  constructor(
    readonly ctx: unknown,
    readonly env: Env,
  ) {}
}
export const env = {};
