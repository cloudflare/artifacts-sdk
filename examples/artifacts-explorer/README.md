# Artifacts Explorer

A repository viewer for Cloudflare Artifacts, built on `@cloudflare/artifacts`.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cloudflare/artifacts-sdk/tree/main/examples/artifacts-explorer)

## Run on mock data

```sh
pnpm install
pnpm dev
```

## This is a demo

The Explorer never mints, lists or shows real repository tokens, even when it
talks to your Worker. Token values are fake (`art_v2_demo_…`), and a
**Demo: not connected to real Artifacts APIs** notice opens from the avatar at
the top right, next to a link to the SDK docs. `src/demoTokens.ts` answers the token routes in the browser,
and `worker/index.ts` refuses them. The handler leaves the one-time `token` out
of create, import and fork responses, as it does by default.

A real app mints tokens on its server, after `authorize` has checked the user
may use that repo, and hands each one to the user only once.

In mock mode (the default), everything else is an in-browser copy of
Artifacts too: the sample repos, and template imports, which fetch nothing.

## Authors and avatars

Commit authors show an avatar, GitHub-style. `src/people.ts` maps each
author's email to a name and photo, or to an agent with a Kumo or Phosphor
icon and an **agent** badge. Everyone in it is made up and shows initials;
replace it with your users. `src/mockHistory.ts` adds a demo repo whose history
mixes people and agents, and `src/mockData.ts` adds one repo per stack, two
with a feature branch for **Compare changes** on the Diffs tab.

To try real names and photos locally, create `src/mock-people.local.ts`
(gitignored) that exports `people`, in the same shape as in `people.ts`.
The avatar at the top right reads `public/avatar.png`, which is gitignored too;
without it, it shows initials.

## The Kumo Artifacts block

The file tree, code view, diffs and Markdown preview come from the Kumo
Artifacts block, installed into `src/components/kumo/artifacts/` with
`kumo add Artifacts` from @cloudflare/kumo 2.22.0. The Explorer uses those
parts on its own pages instead of the block's whole `<Artifacts>` view. The
files are yours to edit; the one local change exports `MarkdownContent` from
`artifacts-previews.tsx`, so Markdown renders outside `<Artifacts>`.

## Templates

The repository list offers **Start from a template**. The list is this
example's own, in `src/config.ts`: replace it with your starters. Each entry is
`{ url, branch?, depth? }` plus what the card shows. Clicking a card imports it
into a new repo named after its `id`. The SDK ships no list; the app calls
`useCreateFromTemplate` with the entry, and the Worker only imports from hosts
in `allowTemplateUrl.hosts`.

In mock mode an import takes about 4 seconds, like production. Add `?fault=422`
or `?fault=413` to the page URL (before the `#`) to see a failed import.

## Run against your account

`worker/index.ts` serves the built app and the SDK proxy at `/api/artifacts`
from one Worker. Its `authorize` verifies the Cloudflare Access JWT on every
API request: signed-in users can read, and only the emails in `WRITERS` can
change anything. Artifacts is available on all plans (Workers Free includes
1,000 operations per day and 100 MB total storage, up to 32 MB per repo; see
[Artifacts pricing](https://developers.cloudflare.com/artifacts/platform/pricing/)).

Use the **Deploy to Cloudflare** button above, or deploy from this folder:

1. Pick an Artifacts namespace name and put it in `wrangler.jsonc`
   (`artifacts[0].namespace` and `ARTIFACTS_NAMESPACE`). Artifacts creates the
   namespace automatically with its first repo.
2. Build and deploy:

   ```sh
   pnpm build
   npx wrangler deploy
   ```

3. In the Cloudflare dashboard, go to **Workers & Pages** > select your Worker >
   **Access**, and select **Protect this Worker behind Access** (choose
   **All traffic** to cover `workers.dev`, previews and any custom domain). Copy
   the team domain and AUD tag it shows into `ACCESS_TEAM_DOMAIN` and
   `ACCESS_AUD`, set `WRITERS`, and deploy again (or edit the variables in
   **Settings**). In the Access application's cookie settings, set **SameSite**
   to Lax and turn on **HttpOnly**; both are off by default (see
   [Cookies and cross-site requests](https://github.com/cloudflare/artifacts-sdk/blob/main/docs/guides/proxy-worker.md#cookies-and-cross-site-requests)).
4. Open the Worker, turn on **Use a live proxy** in a repo's Settings and keep `/api/artifacts`.

Worker-level Access protects every domain associated with the Worker
(`workers.dev`, previews, routes and Custom Domains) so only users who pass
your Access policy can reach it. Until Access is on and `ACCESS_TEAM_DOMAIN`
and `ACCESS_AUD` match it, every `/api/artifacts/*` request fails closed with
401 and a message saying the Worker is not behind Access; the app still works
on mock data, and no repository data is served. The Worker also sends
`X-Frame-Options: DENY` and `frame-ancestors 'none'`, so no other site can
frame the app.
