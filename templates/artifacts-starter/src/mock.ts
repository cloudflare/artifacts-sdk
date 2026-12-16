import { createMockArtifactsTransport } from '@cloudflare/artifacts/mock';

/** `npm run dev`: the SDK's sample repos, in the browser, so no Worker and no account. */
export const mock = { namespace: 'acme-agents', transport: createMockArtifactsTransport() };
