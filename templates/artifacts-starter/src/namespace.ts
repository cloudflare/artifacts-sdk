/**
 * The Artifacts namespace this app shows: the Worker serves it under this
 * name and the browser asks for it. Keep it the same as the `ARTIFACTS`
 * binding's namespace in cloudflare.config.ts. Artifacts creates the
 * namespace with its first repo.
 */
export const NAMESPACE = 'artifacts-starter';
