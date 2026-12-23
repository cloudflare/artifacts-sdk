# Scenarios

Demo apps that use the SDK the way real hosts do, with Playwright checks. They run in CI and
with `pnpm scenarios` (or `pnpm dev:scenarios` to click around at http://localhost:5190/apps/<name>/),
not in `pnpm check`.

Every browser app goes through the real path: proxy transport → `createArtifactsHandler` with an
`authorize` policy → the SDK's mock transport (`createMockArtifactsTransport`) seeded from
`server/fixtures.ts`.

[The revision reader](server/snapshot.ts) binds one selected commit and
limits reads for an authorized view. Its integration test runs in `pnpm test`.

| Scenario | What it checks |
| --- | --- |
| `agent-workspace` | Line selections from two revisions reach an agent prompt with SHA-pinned citations; unicode and deep paths |
| `pr-review` | A 120-file branch compare from the merge base (`compareBranches`), so later work on main does not show as deleted: statuses, exact renames, binaries, time to ready |
| `tenant-portal` | Tenant isolation, 401/403 messages in the UI, no cached data across sessions, traversal and account-wide routes blocked |
| `flaky-network` | 503 retries recover, hard outages show an error, slow earlier responses never replace the latest file, unmount mid-request |
| `embedded-widgets` | Several providers on one page: sessions stay apart, widgets sharing a provider dedupe requests |
| `artifacts-starter` | `templates/artifacts-starter` on its sample data (`vite --mode mock`, its own dev server): list → repo → file |
| `release-notes` (Node, Vitest) | A server-side job on the Promise and Effect clients, including a 250-commit paginated history (`pnpm test`) |

> Note: `@tanstack/react-query` and `@cloudflare/config` in `scenarios/package.json` are used by `scripts/check-doc-snippets.mjs` (`pnpm check:docs`) to type-check code fences in `docs/`.

## Packed consumer checks

Run `pnpm check:consumers` with Node 24.12 or later, npm and Git.
The command packs the workspace SDK and installs the dependencies listed in
`compat/package.json` in a disposable directory. It needs registry access and
local loopback ports. It runs the [Alchemy Worker](compat/worker.ts) type check,
exercises the real Alchemy Layer with a fake host, switches viewers in the
published Kumo block and runs overlapping reads and a Git-backed tree listing
in workerd.

The [revision checks](compat/revisions.worker.mjs) run in CI with
`pnpm scenarios` against the workspace SDK, and with `pnpm check:consumers`
against the packed SDK. Both runs compare the SDK with
direct binding reads on the same local Git repository. Two pushes exercise a
moving branch, a pinned snapshot and a branch named after the previous
commit's prefix. The checks also cover empty logs, pagination past the end
and a missing repository. Miniflare handles some ref forms differently from
[production](../docs/artifacts-api.md#simulator-vs-production), so the
fixture compares SDK HEAD and qualified reads with the known default branch.

Git writes target a temporary loopback repository. The suite uses no
Cloudflare credentials. The Alchemy beta's transitive Effect 4.1 peer
ranges can produce warnings when tested with Effect 4.2.
