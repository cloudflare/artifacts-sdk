# @cloudflare/artifacts

## 0.2.0

### Minor Changes

- d31a8d6: Resolve mutable refs fresh by default. Set `engine: { refCacheTtlMs: 30_000 }` to reuse branch and tag tips for 30 seconds. For raw URLs from HEAD or qualified refs use `(await repo.snapshot(ref)).getRawFileUrl(path)` or pass a full hash. Synchronous URL generation no longer uses expired tips.
- 97d32cb: Pass branch and tag names to Artifacts unchanged, even when they match a cached commit prefix. Use the full 40-character ID for commits. Previous releases could select the wrong revision after reading history.
- 5ecf726: Return an empty history page for an unresolved ref across the client, Effect, store and loaders. This matches the Artifacts log. Repository and permission errors still propagate. Use a snapshot when you need to verify that a ref resolves to a commit.
- 1a8e4b4: Set refsFallback to 'none' on a binding, REST transport or proxy handler to prevent fallback Git token creation. The default stays 'git'.
- c3f9765: Repository lists and loaders now return partial when some namespaces are unavailable. Keep successful rows and retry from the first page.
- c8f85c7: Add read-only clients and binding transports for viewers and agents. The built-in server transports use native ref discovery without minting Git credentials for these clients.
- 46aae23: Open a repository snapshot with `repo.snapshot(ref)` or the Effect reader's `snapshot(namespace, repo, ref)`. Paths, files, raw URLs and history stay on the same commit across pushes.
- 0e01d82: Effect programs can now request separate reader, writer and token services. The writer omits implicit credentials from repository creation receipts.
- 7c5a5e7: Check outcome and refsStatus after a template import. Direct clients can distinguish unconfirmed imports from acknowledged ones. The proxy returns a conflict when it cannot confirm creation.

### Patch Changes

- bc4e778: Use the native recursive readTree operation on Workers and retain support for older handles. Direct callers can inspect the original binding error through cause.
- 1a44489: Reject invalid commits and mismatched hashes before caching data from a commit read or a history page.
- c546a1a: Docs: the diff guide uses the Kumo Artifacts block; type comments describe plain unified patches.
- a2b913e: Retry each upstream file search read on the server without replaying the whole proxy request. Recursive pages respect the supplied Effect clock, cancellation and traversal limits.
- 842e2a4: Accept trailing hyphens and enforce the 2–63 character limit on physical namespace names. Short local aliases still work on bindings.
- f1b3cc7: Add an Alchemy v2 Worker example for using Artifacts through an Effect Layer or a request-scoped client.
- f39df27: Keep full commit IDs pinned when resolving repository reads. A loader now reports a missing commit even if a branch or tag has the same name. Use a qualified ref such as `refs/tags/<name>` to request that tag explicitly.
- 04b294c: Changing sessionKey on ArtifactsProvider now remounts its children. This clears repository rows, selections and other local state when switching viewers.
- 9541e96: Keep pending ref reads and token requests local to each Worker request. Ref freshness now follows the caller’s Effect clock and loaders use the same qualified branch and tag rules as the client.

## 0.1.0

### Minor Changes

- Initial release of @cloudflare/artifacts. Needs Node 20 or later; the React hooks work with React 18 and 19, and `/store` runs their cache without React.
