---
"@cloudflare/artifacts": minor
---

Resolve mutable refs fresh by default. Set `engine: { refCacheTtlMs: 30_000 }` to reuse branch and tag tips for 30 seconds. For raw URLs from HEAD or qualified refs use `(await repo.snapshot(ref)).getRawFileUrl(path)` or pass a full hash. Synchronous URL generation no longer uses expired tips.
