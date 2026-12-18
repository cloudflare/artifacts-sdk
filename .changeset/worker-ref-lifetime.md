---
"@cloudflare/artifacts": patch
---

Keep pending ref reads and token requests local to each Worker request. Ref freshness now follows the caller’s Effect clock and loaders use the same qualified branch and tag rules as the client.
