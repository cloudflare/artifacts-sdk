# Artifacts Starter

A small app that shows your team's [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/)
repos with the Kumo Artifacts block: the repo list, files, READMEs, branches,
tags and history. One Worker serves the app and a read-only API on
`@cloudflare/artifacts`, behind Cloudflare Access.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cloudflare/artifacts-sdk/tree/main/templates/artifacts-starter)

For create, fork, delete, tokens, diffs and templates, see the full example,
[Artifacts Explorer](https://github.com/cloudflare/artifacts-sdk/tree/main/examples/artifacts-explorer).

## Run it locally

```sh
npm install
npm run dev           # sample repos in the browser: no Worker, no account
npm run dev:binding   # the Worker, with a local Artifacts simulator (starts empty, needs Git 2.32+)
```

Locally there is no Access in front, so the Worker skips the Access check in
`npm run dev:binding`. The production build leaves that out.

## Deploy

1. Deploy with the **Deploy to Cloudflare** button above, or `npm run deploy`.
   Every `/api/artifacts` request answers 401 until Access is set up.
2. In the Cloudflare dashboard, go to **Workers & Pages** > select your Worker >
   **Access**, and select **Protect this Worker behind Access** (choose
   **All traffic** to cover `workers.dev`, previews and any custom domain).
3. In `cloudflare.config.ts`, set `ACCESS_TEAM_DOMAIN` to your team domain
   (`https://<team>.cloudflareaccess.com`) and `ACCESS_AUD` to the Access
   application's AUD tag. The app shows the `artifacts-starter` namespace,
   which Artifacts creates with its first repo; to show another, change it in
   the `ARTIFACTS` binding there and in `src/namespace.ts`.
4. Deploy again. If you used the button, push to the repo it made for you.

## How Access protects it

Access signs people in before any request reaches the Worker. The Worker then
checks the Access JWT on every API request (`worker/access.ts`): its
signature, issuer, audience and expiry. Without a JWT it answers 401 and says
the Worker is not behind Access; with a JWT that does not verify, 401 again.
It reads with the binding, so the browser never holds a token, and it only
reads: writes and token routes answer 405.

## Change it

- `src/App.tsx`: the page. `kumo add Artifacts` from @cloudflare/kumo 2.22.0
  installed the block's source into `src/components/kumo/artifacts`; it is
  yours to edit.
- `worker/index.ts`: the API. To let people create or delete repos, switch
  `handleArtifacts` to `createArtifactsHandler` with an `authorize` that
  checks who may write (the Explorer's Worker does), and pass the block's
  `onCreateRepo` and `onDeleteRepo`.
