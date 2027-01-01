import { expect, it } from 'vite-plus/test';
import { createArtifactsClient } from './client.js';
import { createMockArtifactsTransport } from './mock/index.js';

function setup() {
  const transport = createMockArtifactsTransport({
    latencyMs: 0,
    repos: { acme: { app: {
      commits: [
        { message: 'first', files: { 'README.md': 'draft' } },
        { message: 'second', files: { 'README.md': 'updated', 'new.txt': 'new' } },
      ],
      tags: { v1: 0 },
    }, empty: { commits: [] } } },
  });
  return createArtifactsClient({ transport });
}

it('binds paths, content, raw bytes and history to the selected commit', async () => {
  const repo = setup().repo('acme', 'app');
  const view = await repo.snapshot('v1');
  expect(Object.isFrozen(view)).toBe(true);
  expect(view.hash).toBe((await repo.refs()).tags[0]?.hash);
  expect(await view.listFilePaths()).toEqual(['README.md']);
  expect((await view.getFile('README.md')).file.contents).toBe('draft');
  expect(new TextDecoder().decode((await view.getRawFile('README.md')).bytes)).toBe('draft');
  expect((await view.listCommits()).items.map((commit) => commit.message)).toEqual(['first']);
  expect((await repo.snapshot()).hash).not.toBe(view.hash);
});

it('distinguishes missing revisions from empty or missing repositories', async () => {
  const client = setup();
  for (const ref of ['missing', 'refs/heads/missing', 'f'.repeat(40)]) {
    await expect(client.repo('acme', 'app').snapshot(ref)).rejects.toMatchObject({ name: 'ArtifactsRefNotFoundError' });
  }
  for (const ref of ['HEAD', 'refs/heads/main']) {
    await expect(client.repo('acme', 'empty').snapshot(ref)).rejects.toMatchObject({
      name: 'ArtifactsNotFoundError', message: expect.stringContaining('no commits'),
    });
  }
  await expect(client.repo('acme', 'missing').snapshot()).rejects.toMatchObject({ name: 'ArtifactsNotFoundError' });
});

it('preserves limits and cancellation and rejects attempts to change revisions', async () => {
  const repo = setup().repo('acme', 'app');
  const view = await repo.snapshot('v1');
  const signal = AbortSignal.abort();
  await expect(repo.snapshot('v1', { signal })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(view.getFile('README.md', { signal })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(view.getRawFile('README.md', { maxBytes: 2 })).rejects.toMatchObject({ status: 413 });
  await expect(view.getFile('README.md', { maxBytes: 2 })).rejects.toMatchObject({ status: 413 });
  const page = { ref: 'main', limit: 1 };
  await expect(view.listCommits(page)).rejects.toMatchObject({ status: 400 });
  const extra = { maxBytes: 100, blobHash: 'f'.repeat(40) };
  await expect(view.getFile('README.md', extra)).rejects.toMatchObject({ status: 400 });
  expect(view).not.toHaveProperty('tokens');
  expect(view).not.toHaveProperty('delete');
});
