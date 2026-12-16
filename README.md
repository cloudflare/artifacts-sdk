# @cloudflare/artifacts

TypeScript, Effect v4, and React SDK for Cloudflare Artifacts: commit logs,
file trees, files, branches and tags, commit and branch diffs, tokens, and a
Worker handler that proxies it all to the browser behind your own `authorize`.

```sh
pnpm add @cloudflare/artifacts
```

| Entry point | For |
|---|---|
| `@cloudflare/artifacts` | Promise client, read-only loaders (`createArtifactsLoaders`), browser-safe transports (proxy, token), diff helpers, types |
| `@cloudflare/artifacts/react` | `ArtifactsProvider`, `useArtifactsLoaders`, and hooks (`useRefs`, `useCommits`, `useFile`, `useCompareBranches`, `useLastChanges`, …) |
| `@cloudflare/artifacts/store` | The hooks' query cache without React (for Vue, Solid, Svelte or plain code), and query and mutation definitions for TanStack Query or any other cache |
| `@cloudflare/artifacts/effect` | Effect v4 services and layers |
| `@cloudflare/artifacts/server` | Server only: `createArtifactsHandler` and read-only `handleArtifacts` for Workers, Node and any `Request → Response` host, and the binding and API-token transports |
| `@cloudflare/artifacts/mock` | In-memory transport for tests, demos and Storybook |

## Docs

- [Quickstart](docs/quickstart.md): a repo view on mock data in under a minute.
- Guides: [Proxy from a Worker with `authorize`](docs/guides/proxy-worker.md) (and `handleArtifacts`, caching),
  [Use with the Kumo Artifacts block](docs/guides/kumo-block.md) (loaders and provider setup),
  [Build a diff view](docs/guides/diff-view.md), [Use the Effect client](docs/guides/effect-client.md),
  [Start from a template](docs/guides/templates.md) (your app keeps the list; the SDK imports),
  [Use the store without React](docs/guides/store.md) (adapters, TanStack Query, the session rule),
  [Run against the local simulator](docs/guides/local-simulator.md) (a real binding, no account).
- Reference: [how the real Artifacts API behaves](docs/artifacts-api.md) (refs, pagination,
  errors, binding vs REST).
- [`llms.txt`](llms.txt) for coding agents.

## Requirements and versioning

Node 20 or later (or any runtime with `fetch` and Web Streams), and React 18 or
19 for `/react` only. The package follows Semantic Versioning; what that means
in 0.x is in the [package README](packages/sdk/README.md#versioning).

## Run the example

```sh
pnpm install
pnpm dev   # examples/artifacts-explorer on mock data
```

To run it against your own account behind Cloudflare Access, see
[examples/artifacts-explorer/README.md](examples/artifacts-explorer/README.md).
Artifacts Explorer is built with [Kumo](https://github.com/cloudflare/kumo),
[`@pierre/trees`](https://www.npmjs.com/package/@pierre/trees) and
[`@pierre/diffs`](https://www.npmjs.com/package/@pierre/diffs) (Apache-2.0).

To show your team's repos with the Kumo Artifacts block, start from
[templates/artifacts-starter](templates/artifacts-starter/README.md): one Worker
and one page behind Cloudflare Access, with a Deploy to Cloudflare button.

## Support

- Bugs and feature requests: [GitHub issues](https://github.com/cloudflare/artifacts-sdk/issues).
- Questions: the [Cloudflare Developers Discord](https://discord.cloudflare.com).
- Security vulnerabilities: never in public; see [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the checks CI runs, changesets and pull
requests.

## Publishing a snapshot

`scripts/publish-snapshot.sh <out-dir>` exports the committed tree, minus dev-only files,
as one orphan "Initial commit" in a new directory, for a fresh public repo. It pushes
nothing. Set `SNAPSHOT_CHECK` to a scan script to check the snapshot first.

## License

Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party code and its
licences are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
