---
"@cloudflare/artifacts": minor
---

Pass branch and tag names to Artifacts unchanged, even when they match a cached commit prefix. Use the full 40-character ID for commits. Previous releases could select the wrong revision after reading history.
