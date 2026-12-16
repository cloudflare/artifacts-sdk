# Security policy

Please don't report security vulnerabilities in public GitHub issues, discussions or
pull requests.

Report them through one of these:

- [HackerOne](https://hackerone.com/cloudflare). All Cloudflare products, this SDK
  included, are in scope. A valid report on a bounty-eligible asset moves to the
  private bug bounty program, and you're invited to take part.
- [Report a vulnerability](https://github.com/cloudflare/artifacts-sdk/security/advisories/new)
  on this repository (GitHub private vulnerability reporting).
- Email [security@cloudflare.com](mailto:security@cloudflare.com). To encrypt your
  message, encrypt it inside the body with
  [our PGP key](https://www.cloudflare.com/gpg/security-at-cloudflare-pubkey-06A67236.txt);
  our mail system doesn't handle PGP/MIME well.

Cloudflare's disclosure policy is at <https://www.cloudflare.com/disclosure/>. Abuse
reports go to <https://www.cloudflare.com/abuse/>.

## Supported versions

Security fixes go into the latest published version of `@cloudflare/artifacts`.

## Verifying a release

Every release is published from this repository's `release.yml` workflow with npm
trusted publishing, so it carries a provenance attestation that names the commit and
workflow that built it:

```sh
npm audit signatures
npm view @cloudflare/artifacts@<version> dist.attestations.provenance
```
