---
"@cloudflare/artifacts": patch
---

Keep full commit IDs pinned when resolving repository reads. A loader now reports a missing commit even if a branch or tag has the same name. Use a qualified ref such as `refs/tags/<name>` to request that tag explicitly.
