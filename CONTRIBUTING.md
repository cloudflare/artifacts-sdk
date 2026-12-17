# Contributing

Thanks for your interest in `@cloudflare/artifacts`.

## Issues first

- **Bugs**: [open an issue](https://github.com/cloudflare/artifacts-sdk/issues/new/choose)
  with the smallest code that shows the problem. The mock transport
  (`@cloudflare/artifacts/mock`) makes a reproduction easy to share.
- **Features and API changes**: open an issue before you write code, so we can agree on
  the design first.
- **Small fixes** (a typo, a clearer error message) can go straight to a pull request.
- **Security issues**: never in public. See [SECURITY.md](SECURITY.md).

## Setup

You need the Node version in [`.node-version`](.node-version) and the pnpm version in
`packageManager` in [`package.json`](package.json) (`corepack enable` picks it up).

```sh
pnpm install
pnpm dev   # examples/artifacts-explorer on mock data
```

| Path | What |
|---|---|
| `packages/sdk` | The published package |
| `examples/artifacts-explorer` | Example app (private, not published) |
| `templates/artifacts-starter` | Deployable starter with the Kumo Artifacts block (private, not published) |
| `scenarios` | Demo apps with Playwright checks (private, not published) |
| `docs` | Guides; copied into the package at pack time |

## Checks

CI runs all of these on every pull request. Run them before you push:

```sh
pnpm check        # no old package name, then builds the SDK, lint, typecheck, unit tests,
                  # package contract, and the packed tarball installed into a temp app
pnpm test:dev     # React hook integration and perf tests
pnpm check:docs   # type-checks every ts/tsx snippet in the docs
pnpm check:repro  # two clean builds and packs give the same sha256
pnpm check:linux-install  # clean linux/amd64 pnpm install --frozen-lockfile in Docker (skips if Docker is unavailable)
pnpm build        # the SDK and the example
pnpm scenarios    # demo apps + Playwright (first run: pnpm --filter @scenarios/artifacts-sdk exec playwright install chromium)
```

Add or update tests with your change. When you change the public API, update the docs,
`llms.txt` and the package contract (`packages/sdk/scripts/check-contract.mjs`) in the
same pull request.

## Changesets

Until 0.1.0 is published, **do not add changesets**: `.changeset/initial-release.md`
covers everything up to then.

After that, every change a user of the package can see (a new or changed API, a fix, a
new default) adds one:

```sh
pnpm changeset
```

Pick `@cloudflare/artifacts`, choose `patch`, `minor` or `major`, write one or two
plain sentences about what changed for the user, and commit the `.changeset/*.md` file
with your change. Internal-only changes (tests, examples, scenarios, tooling, docs that
don't change behaviour) don't need one. See [.changeset/README.md](.changeset/README.md).

Every pull request gets one `release:*` label (`release: major`, `release: minor`,
`release: patch`, or `release: none`) set automatically from its changeset and changed
files. Pull requests that change files shipped in `@cloudflare/artifacts` without a
changeset fail the **Release label** check unless a maintainer adds `release: next`
(for build or config changes that ship in the next tarball without a changelog entry).
Changes that only touch `devDependencies`, `scripts`, or `packageManager` in
`packages/sdk/package.json` (including `catalog:` swaps with the same resolved range)
get `release: none` automatically, even if a dev-tool bump moves tarball bytes.

## Releases

Maintainers release from GitHub Actions only (`.github/workflows/release.yml`):

1. Each push to `main` with pending changesets opens or updates the **Version Packages**
   pull request, which bumps the version and writes `CHANGELOG.md`.
2. Merging it publishes the new version to npm with trusted publishing (no npm token)
   and provenance, then tags it and creates a GitHub release.

## Pull requests

- Keep each pull request to one change, with a description of what changed and why.
- A maintainer from [CODEOWNERS](.github/CODEOWNERS) reviews it. CI must pass.
- There's no CLA or DCO sign-off. By contributing, you agree that your contribution is
  licensed under the [Apache License 2.0](LICENSE).

## Conduct

This project follows the Cloudflare
[Code of Conduct](https://github.com/cloudflare/.github/blob/main/CODE_OF_CONDUCT.md).
Questions about contributing: [opensource@cloudflare.com](mailto:opensource@cloudflare.com).
