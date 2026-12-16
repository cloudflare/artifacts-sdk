/// <reference types="vite/client" />

/**
 * Who the demo commits are by, keyed by the commit author's email. Display
 * only: the mock data keeps its example.com authors, and this file decides
 * the name, photo or icon shown next to them. Replace it with your own users.
 *
 * Everyone here is made up, with an illustrated avatar. To try real names and
 * photos in `vite dev`, add `mock-people.local.ts` next to this file (it is
 * gitignored, and a build leaves it out):
 *
 *   export const people: Record<string, MockPerson> = {
 *     'maya@example.com': { name: 'Your Name', avatarUrl: 'data:image/png;base64,…' },
 *   };
 */

export interface MockPerson {
  name: string;
  /** Any image URL. Without one, the avatar shows initials. */
  avatarUrl?: string;
}

/** Icons from Kumo and Phosphor only, so no third-party logos or names. */
export type AgentIcon = 'cloudflare' | 'robot' | 'checks' | 'updates';

export interface MockAgent {
  name: string;
  icon: AgentIcon;
}

/** Illustrated avatars in public/avatars: Avatar Lab "Ballpoint · Highlighter" (DiceBear custom style), CC0 1.0. */
const avatar = (id: string) => `${import.meta.env.BASE_URL}avatars/${id}.svg`;

const FICTIONAL_PEOPLE = new Map<string, MockPerson>([
  ['maya@example.com', { name: 'Maya Chen', avatarUrl: avatar('maya') }],
  ['devon@example.com', { name: 'Devon Park', avatarUrl: avatar('devon') }],
  ['priya@example.com', { name: 'Priya Raman', avatarUrl: avatar('priya') }],
  ['sam@example.com', { name: 'Sam Okafor', avatarUrl: avatar('sam') }],
  ['elena@example.com', { name: 'Elena Rostova', avatarUrl: avatar('elena') }],
  ['hannah@example.com', { name: 'Hannah Cho', avatarUrl: avatar('hannah') }],
  ['samir@example.com', { name: 'Samir Patel', avatarUrl: avatar('samir') }],
  ['tomasz@example.com', { name: 'Tomasz Kowalski', avatarUrl: avatar('tomasz') }],
]);

export const AGENTS = new Map<string, MockAgent>([
  ['agent@example.com', { name: 'Workers AI agent', icon: 'cloudflare' }],
  ['agents-sdk-bot@example.com', { name: 'Agents SDK bot', icon: 'robot' }],
  ['artifacts-ci@example.com', { name: 'Artifacts CI', icon: 'checks' }],
  ['deps-bot@example.com', { name: 'Dependency bot', icon: 'updates' }],
]);

// `import.meta.glob` matches nothing when the file is missing, so the build never needs it.
const local = import.meta.glob<{ people?: Record<string, MockPerson> }>('./mock-people.local.ts', { eager: true });

const PEOPLE = new Map([...FICTIONAL_PEOPLE, ...Object.entries(Object.values(local)[0]?.people ?? {})]);

/**
 * The signed-in user in the header. `public/avatar.png` is gitignored: put a
 * photo there to see it in `vite dev` (a build leaves it out). Without it, the
 * avatar shows initials.
 */
export const VIEWER: MockPerson = { name: 'Demo User', avatarUrl: `${import.meta.env.BASE_URL}avatar.png` };

export type CommitIdentity =
  | { kind: 'human'; name: string; avatarUrl?: string }
  | { kind: 'agent'; name: string; icon: AgentIcon };

export function identityOf(author: { name: string; email: string }): CommitIdentity {
  const email = author.email.toLowerCase();
  const agent = AGENTS.get(email);
  if (agent) {
    return { kind: 'agent', ...agent };
  }
  const person = PEOPLE.get(email);
  return { kind: 'human', name: person?.name ?? author.name, avatarUrl: person?.avatarUrl };
}
