import { restrictTransport } from '../access.js';
import { createReadOnlyBindingTransport } from '../binding.js';
import type { ReadOnlyArtifactsWorkerBinding, ReadOnlyBindingTransportOptions } from '../binding.js';
import { ArtifactsClient } from '../client.js';
import type { RepoHandle } from '../client.js';
import type { ArtifactsEngineOptions } from '../effect/index.js';
import { assertKnownOptions } from '../options.js';
import { DEFAULT_NAMESPACE } from '../routes.js';
import type { ArtifactsTransport } from '../transport.js';

type Options = { engine?: Omit<ArtifactsEngineOptions, 'allowTemplateUrl'> };
type Single = Options & { binding: ReadOnlyArtifactsWorkerBinding };
type Multiple = Options & (ReadOnlyBindingTransportOptions | { transport: ArtifactsTransport });

/** Pick methods explicitly. Returning a full client with a narrower TS type
 * would still expose its transport, engine and mutations to JavaScript. */
function repoReader({ namespace, name, snapshot, get, refs, commits, commit, tree, fileTree, filePaths,
  file, raw, rawUrl, fileText, blob, blobBytes, commitDiff, compareCommits, lastChanges, compareBranches }: RepoHandle) {
  return Object.freeze({
    namespace, name, snapshot, get, refs, commits, commit, tree, fileTree, filePaths, file, raw, rawUrl,
    fileText, blob, blobBytes, commitDiff, compareCommits, lastChanges, compareBranches,
  });
}

export type ReadOnlyRepoHandle = ReturnType<typeof repoReader>;

function reader(client: ArtifactsClient) {
  return Object.freeze({
    listNamespaces: client.listNamespaces.bind(client),
    getNamespace: client.getNamespace.bind(client),
    listReposAcross: client.listReposAcross.bind(client),
    listRepos: client.listRepos.bind(client),
    getRepo: client.getRepo.bind(client),
    snapshot: client.snapshot.bind(client),
    listRefs: client.listRefs.bind(client),
    listCommits: client.listCommits.bind(client),
    getCommit: client.getCommit.bind(client),
    getTree: client.getTree.bind(client),
    getFileTree: client.getFileTree.bind(client),
    listFilePaths: client.listFilePaths.bind(client),
    getFile: client.getFile.bind(client),
    getFileText: client.getFileText.bind(client),
    getRawFile: client.getRawFile.bind(client),
    getRawFileUrl: client.getRawFileUrl.bind(client),
    getBlob: client.getBlob.bind(client),
    getBlobBytes: client.getBlobBytes.bind(client),
    getCommitDiff: client.getCommitDiff.bind(client),
    compareCommits: client.compareCommits.bind(client),
    compareBranches: client.compareBranches.bind(client),
    lastChanges: client.lastChanges.bind(client),
    repo: (namespace: string, name: string) => repoReader(client.repo(namespace, name)),
  });
}

export type ReadOnlyArtifactsClient = ReturnType<typeof reader>;

function namespaceReader(client: ReadOnlyArtifactsClient) {
  return Object.freeze({
    listRepos: client.listRepos.bind(null, DEFAULT_NAMESPACE),
    getRepo: client.getRepo.bind(null, DEFAULT_NAMESPACE),
    snapshot: client.snapshot.bind(null, DEFAULT_NAMESPACE),
    listRefs: client.listRefs.bind(null, DEFAULT_NAMESPACE),
    listCommits: client.listCommits.bind(null, DEFAULT_NAMESPACE),
    getCommit: client.getCommit.bind(null, DEFAULT_NAMESPACE),
    getTree: client.getTree.bind(null, DEFAULT_NAMESPACE),
    getFileTree: client.getFileTree.bind(null, DEFAULT_NAMESPACE),
    listFilePaths: client.listFilePaths.bind(null, DEFAULT_NAMESPACE),
    getFile: client.getFile.bind(null, DEFAULT_NAMESPACE),
    getFileText: client.getFileText.bind(null, DEFAULT_NAMESPACE),
    getRawFile: client.getRawFile.bind(null, DEFAULT_NAMESPACE),
    getRawFileUrl: client.getRawFileUrl.bind(null, DEFAULT_NAMESPACE),
    getBlob: client.getBlob.bind(null, DEFAULT_NAMESPACE),
    getBlobBytes: client.getBlobBytes.bind(null, DEFAULT_NAMESPACE),
    getCommitDiff: client.getCommitDiff.bind(null, DEFAULT_NAMESPACE),
    compareCommits: client.compareCommits.bind(null, DEFAULT_NAMESPACE),
    compareBranches: client.compareBranches.bind(null, DEFAULT_NAMESPACE),
    lastChanges: client.lastChanges.bind(null, DEFAULT_NAMESPACE),
    repo: client.repo.bind(null, DEFAULT_NAMESPACE),
  });
}

export type ReadOnlyNamespaceClient = ReturnType<typeof namespaceReader>;

/** A single binding fixes the namespace, e.g. reader.repo('app').refs(). */
export function createReadOnlyArtifactsClient(options: Single): ReadOnlyNamespaceClient;
/** With namespaces or a transport, keep the usual namespace-first arguments. */
export function createReadOnlyArtifactsClient(options: Multiple): ReadOnlyArtifactsClient;
export function createReadOnlyArtifactsClient(options: Single | Multiple): ReadOnlyNamespaceClient | ReadOnlyArtifactsClient {
  const source = 'binding' in options ? 'binding' : 'namespaces' in options ? 'namespaces' : 'transport';
  assertKnownOptions('createReadOnlyArtifactsClient', options, [source, 'engine']);
  const transport = 'binding' in options
    ? createReadOnlyBindingTransport({ namespaces: { [DEFAULT_NAMESPACE]: options.binding } })
    : 'namespaces' in options
      ? createReadOnlyBindingTransport({ namespaces: options.namespaces })
      : restrictTransport(options.transport, 'reader');
  const result = reader(new ArtifactsClient(transport, options.engine));
  return 'binding' in options ? namespaceReader(result) : result;
}
