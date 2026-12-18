---
"@cloudflare/artifacts": patch
---

Use the native recursive readTree operation on Workers and retain support for older handles. Direct callers can inspect the original binding error through cause.
