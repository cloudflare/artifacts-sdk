---
"@cloudflare/artifacts": patch
---

Changing sessionKey on ArtifactsProvider now remounts its children. This clears repository rows, selections and other local state when switching viewers.
