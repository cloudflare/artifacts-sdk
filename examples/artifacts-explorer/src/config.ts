import type { ArtifactsTemplate } from '@cloudflare/artifacts';

/** The Explorer's own template entry: what to import, plus what to show in the picker. */
export interface HubTemplate extends ArtifactsTemplate {
  /** Stable key, and the default name for the new repo. */
  id: string;
  name: string;
  description?: string;
  /** Short stack label on the card, e.g. `Workers · TS`. */
  tags?: string;
  /** SPDX id of the template's licence, shown on the card. */
  licence?: string;
}

/**
 * Starter repos for "Start from a template". The app owns this list; the SDK
 * keeps none. These are this example's own picks: replace them with yours.
 * Each is a public `https://` git repo whose licence allows reuse (checked
 * 2026-12-08). `branch` is the remote's HEAD when it is not `main`.
 */
export const templates: ReadonlyArray<HubTemplate> = [
  {
    id: 'my-agent',
    name: 'AI chat agent',
    description: 'A chat agent with tools and state, built on the Agents SDK.',
    tags: 'Agents SDK · React',
    licence: 'MIT',
    url: 'https://github.com/cloudflare/agents-starter',
    depth: 1,
  },
  {
    id: 'my-workflow',
    name: 'Workflows',
    description: 'A durable, multi-step Workflow with retries.',
    tags: 'Workflows · TS',
    licence: 'Apache-2.0',
    url: 'https://github.com/cloudflare/workflows-starter',
    depth: 1,
  },
  {
    id: 'my-worker',
    name: 'Hello Worker',
    description: 'The smallest Worker. Its default branch is master, not main.',
    tags: 'Workers · JS',
    licence: 'Apache-2.0',
    url: 'https://github.com/cloudflare/worker-template',
    branch: 'master',
    depth: 1,
  },
];

/**
 * Hosts the mock client may import from. With a live proxy, your Worker sets
 * `createArtifactsHandler({ allowTemplateUrl: { hosts } })` instead.
 */
export const templateHosts: ReadonlyArray<string> = ['github.com'];
