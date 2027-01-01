// @vitest-environment jsdom
// Security hardening in the React provider: each test pins one fix.
import { render, waitFor } from '@testing-library/react';
import { expect, it } from 'vite-plus/test';
import { ArtifactsProvider, useRepo } from './react/index.js';
import { createTokenTransport } from './transport.js';

function Repo() {
  useRepo({ namespace: 'ns', repo: 'app' });
  return null;
}

it('a config transport shared across sessions sends the new user\'s token, not the last one\'s', async () => {
  let user = 'alice';
  const sent: Array<string> = [];
  const transport = createTokenTransport({
    baseUrl: 'https://api.example',
    getToken: () => user,
    refreshToken: () => user,
    fetch: async (_input, init) => {
      sent.push(new Headers(init?.headers).get('Authorization') ?? '');
      return Response.json({ success: true, errors: [], messages: [], result: { name: 'app' } });
    },
  });
  const as = (key: string) => (
    <ArtifactsProvider config={{ transport }} sessionKey={key}>
      <Repo />
    </ArtifactsProvider>
  );
  const view = render(as('alice'));
  await waitFor(() => expect(sent).toEqual(['Bearer alice']));
  user = 'bob';
  view.rerender(as('bob'));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toBe('Bearer bob');
});

it('a config that gains or drops fetch builds a new client, so the new fetch is used', async () => {
  const calls: Array<string> = [];
  const fetchAs = (who: string): typeof fetch => async () => {
    calls.push(who);
    return Response.json({ success: true, errors: [], messages: [], result: { name: 'app' } });
  };
  const original = globalThis.fetch;
  globalThis.fetch = fetchAs('global');
  try {
    const view = render(
      <ArtifactsProvider config={{ baseUrl: 'https://app.example/api' }}>
        <Repo />
      </ArtifactsProvider>
    );
    await waitFor(() => expect(calls).toEqual(['global']));
    view.rerender(
      <ArtifactsProvider config={{ baseUrl: 'https://app.example/api', fetch: fetchAs('custom') }}>
        <Repo />
      </ArtifactsProvider>
    );
    await waitFor(() => expect(calls).toEqual(['global', 'custom']));
  } finally {
    globalThis.fetch = original;
  }
});
