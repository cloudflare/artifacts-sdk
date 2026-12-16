# Changesets

This repo uses [Changesets](https://github.com/changesets/changesets) to version
`@cloudflare/artifacts` and write its `CHANGELOG.md`. The changelog is
generated at release; don't edit it by hand.

## When to add one

Until 0.1.0 is published, do not add changesets: `initial-release.md` covers
everything up to then. After that, add a changeset for every change a user of
the package can see: a new or changed API, a fix, a new default.
Internal-only changes (tests, the example app, scenarios, tooling, docs that
don't change behaviour) don't need one.

```sh
pnpm changeset
```

Pick `@cloudflare/artifacts`, choose `patch`, `minor` or `major`, and write
one or two plain sentences about what changed for the user. Commit the new
`.changeset/*.md` file with your change.

## Releasing

```sh
pnpm version-packages   # applies the changesets: bumps the version, writes CHANGELOG.md
pnpm release            # builds and publishes to npm
```

Changelog entries link to commits and pull requests on
`github.com/cloudflare/artifacts-sdk`, the future public repo (set in
`config.json`).
