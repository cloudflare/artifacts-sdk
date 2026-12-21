import { Context, Effect } from 'effect';
import type { CreateRepoResult, ForkRepoResult } from '../types.js';
import type { ArtifactsEffectClient } from './index.js';

export function readerService(client: ArtifactsEffectClient) {
  const { snapshot, listNamespaces, getNamespace, listReposAcross, listRepos, getRepo, listRefs, listCommits,
    getCommit, getTree, getFileTree, listFilePaths, getFile, getFileText, getRawFile, getRawFileUrl,
    getBlob, getBlobBytes, getCommitDiff, compareCommits, compareBranches, lastChanges } = client;
  return Object.freeze({
    snapshot, listNamespaces, getNamespace, listReposAcross, listRepos, getRepo, listRefs, listCommits,
    getCommit, getTree, getFileTree, listFilePaths, getFile, getFileText, getRawFile, getRawFileUrl,
    getBlob, getBlobBytes, getCommitDiff, compareCommits, compareBranches, lastChanges,
  });
}

// A successful create, import or fork may include a one-time write token.
// Return only the receipt fields a writer needs, including the fork count.
function receipt({ id, name, description, default_branch, remote }: CreateRepoResult) {
  return { id, name, description, default_branch, remote };
}

function forkReceipt(result: ForkRepoResult) {
  return { ...receipt(result), ...(result.objects !== undefined && { objects: result.objects }) };
}

export function writerService(client: ArtifactsEffectClient) {
  const { createNamespace, deleteNamespace, deleteRepo, createFromTemplate } = client;
  return Object.freeze({
    createNamespace, deleteNamespace, deleteRepo, createFromTemplate,
    createRepo: (...args: Parameters<ArtifactsEffectClient['createRepo']>) =>
      Effect.map(client.createRepo(...args), receipt),
    forkRepo: (...args: Parameters<ArtifactsEffectClient['forkRepo']>) =>
      Effect.map(client.forkRepo(...args), forkReceipt),
    importRepo: (...args: Parameters<ArtifactsEffectClient['importRepo']>) =>
      Effect.map(client.importRepo(...args), receipt),
  });
}

export function tokenIssuerService({ listTokens, createToken, revokeToken }: ArtifactsEffectClient) {
  return Object.freeze({ listTokens, createToken, revokeToken });
}

export class ArtifactsReader extends Context.Service<ArtifactsReader, ReturnType<typeof readerService>>()(
  '@cloudflare/artifacts/Reader'
) {}

export class ArtifactsWriter extends Context.Service<ArtifactsWriter, ReturnType<typeof writerService>>()(
  '@cloudflare/artifacts/Writer'
) {}

export class ArtifactsTokenIssuer extends Context.Service<ArtifactsTokenIssuer, ReturnType<typeof tokenIssuerService>>()(
  '@cloudflare/artifacts/TokenIssuer'
) {}
