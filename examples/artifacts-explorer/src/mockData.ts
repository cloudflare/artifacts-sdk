import type { MockRepoFixture } from '@cloudflare/artifacts/mock';

/**
 * Sample repos for mock mode, one per stack, so the file tree, language bar
 * and previews have variety. Two have a feature branch for Compare changes,
 * and two have very long names to check truncation. Authors are made-up
 * example.com people that `people.ts` names.
 */
export const sampleRepos = {
  'acme-agents': {
    'agent-checkout-app': {
      description: 'TypeScript + React storefront checkout powered by Workers and Durable Objects',
      branch: 'main',
      commits: [
        {
          message: 'Initialize storefront Worker and Cart UI',
          author: { name: 'Maya Chen', email: 'maya@example.com' },
          files: {
            'README.md':
              '# Agent Checkout App\n\nEdge-rendered storefront with real-time cart persistence.\n\n## Highlights\n\n- **TypeScript + React** frontend\n- **Durable Objects** cart locking\n- **SVG** brand mark preview\n',
            'wrangler.jsonc':
              '{\n  "name": "agent-checkout-app",\n  "main": "src/worker.ts",\n  "compatibility_date": "2026-03-01"\n}\n',
            'src/worker.ts':
              'export interface Env {\n  CART_DO: DurableObjectNamespace;\n}\n\nexport default {\n  async fetch(request: Request, _env: Env): Promise<Response> {\n    const url = new URL(request.url);\n    if (url.pathname === "/api/health") {\n      return Response.json({ status: "ok" });\n    }\n    return new Response("Checkout ready");\n  },\n};\n',
            'src/components/Cart.tsx':
              'export interface CartItem {\n  sku: string;\n  qty: number;\n  priceCents: number;\n}\n\nexport function CartSummary({ items }: { items: CartItem[] }) {\n  const total = items.reduce((sum, item) => sum + item.qty * item.priceCents, 0);\n  return <div>Total: ${(total / 100).toFixed(2)}</div>;\n}\n',
            'public/logo.svg':
              '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40">\n  <rect width="120" height="40" rx="8" fill="#111827"/>\n  <circle cx="24" cy="20" r="8" fill="#f97316"/>\n  <text x="42" y="25" fill="#ffffff" font-family="Inter, sans-serif" font-size="14" font-weight="600">Checkout</text>\n</svg>\n',
          },
        },
        {
          message: 'Add idempotency key check on checkout submit',
          author: { name: 'Devon Park', email: 'devon@example.com' },
          files: {
            'README.md':
              '# Agent Checkout App\n\nEdge-rendered storefront with real-time cart persistence.\n\n## Highlights\n\n- **TypeScript + React** frontend\n- **Durable Objects** cart locking\n- **Idempotent** payment intents\n- **SVG** brand mark preview\n',
            'wrangler.jsonc':
              '{\n  "name": "agent-checkout-app",\n  "main": "src/worker.ts",\n  "compatibility_date": "2026-03-01"\n}\n',
            'src/worker.ts':
              'export interface Env {\n  CART_DO: DurableObjectNamespace;\n}\n\nexport default {\n  async fetch(request: Request, _env: Env): Promise<Response> {\n    const url = new URL(request.url);\n    if (url.pathname === "/api/health") {\n      return Response.json({ status: "ok" });\n    }\n    if (url.pathname === "/api/checkout" && request.method === "POST") {\n      const key = request.headers.get("Idempotency-Key");\n      if (!key) {\n        return Response.json({ error: "Missing Idempotency-Key" }, { status: 400 });\n      }\n      return Response.json({ accepted: true, key });\n    }\n    return new Response("Checkout ready");\n  },\n};\n',
            'src/components/Cart.tsx':
              'export interface CartItem {\n  sku: string;\n  qty: number;\n  priceCents: number;\n}\n\nexport function CartSummary({ items }: { items: CartItem[] }) {\n  const total = items.reduce((sum, item) => sum + item.qty * item.priceCents, 0);\n  return (\n    <section>\n      <span>{items.length} items</span>\n      <strong>${(total / 100).toFixed(2)}</strong>\n    </section>\n  );\n}\n',
            'public/logo.svg':
              '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40">\n  <rect width="120" height="40" rx="8" fill="#111827"/>\n  <circle cx="24" cy="20" r="8" fill="#f97316"/>\n  <text x="42" y="25" fill="#ffffff" font-family="Inter, sans-serif" font-size="14" font-weight="600">Checkout</text>\n</svg>\n',
          },
        },
      ],
      branches: {
        'feat/stripe-retries': {
          from: 1,
          commits: [
            {
              message: 'Add exponential backoff for Stripe payment intent retries',
              author: { name: 'Workers AI agent', email: 'agent@example.com' },
              files: {
                'README.md':
                  '# Agent Checkout App\n\nEdge-rendered storefront with real-time cart persistence.\n\n## Highlights\n\n- **TypeScript + React** frontend\n- **Durable Objects** cart locking\n- **Idempotent** payment intents with exponential backoff retries\n- **SVG** brand mark preview\n',
                'wrangler.jsonc':
                  '{\n  "name": "agent-checkout-app",\n  "main": "src/worker.ts",\n  "compatibility_date": "2026-03-01",\n  "vars": { "MAX_CHECKOUT_RETRIES": "3" }\n}\n',
                'src/worker.ts':
                  'export interface Env {\n  CART_DO: DurableObjectNamespace;\n  MAX_CHECKOUT_RETRIES?: string;\n}\n\nexport default {\n  async fetch(request: Request, env: Env): Promise<Response> {\n    const url = new URL(request.url);\n    if (url.pathname === "/api/health") {\n      return Response.json({ status: "ok" });\n    }\n    if (url.pathname === "/api/checkout" && request.method === "POST") {\n      const key = request.headers.get("Idempotency-Key");\n      if (!key) {\n        return Response.json({ error: "Missing Idempotency-Key" }, { status: 400 });\n      }\n      const maxRetries = Number(env.MAX_CHECKOUT_RETRIES ?? 3);\n      return Response.json({ accepted: true, key, maxRetries });\n    }\n    return new Response("Checkout ready");\n  },\n};\n',
                'src/components/Cart.tsx':
                  'export interface CartItem {\n  sku: string;\n  qty: number;\n  priceCents: number;\n}\n\nexport function CartSummary({ items }: { items: CartItem[] }) {\n  const total = items.reduce((sum, item) => sum + item.qty * item.priceCents, 0);\n  return (\n    <section>\n      <span>{items.length} items</span>\n      <strong>${(total / 100).toFixed(2)}</strong>\n    </section>\n  );\n}\n',
                'public/logo.svg':
                  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40">\n  <rect width="120" height="40" rx="8" fill="#111827"/>\n  <circle cx="24" cy="20" r="8" fill="#f97316"/>\n  <text x="42" y="25" fill="#ffffff" font-family="Inter, sans-serif" font-size="14" font-weight="600">Checkout</text>\n</svg>\n',
              },
            },
          ],
        },
      },
    },
    'realtime-rag-pipeline': {
      description: 'Python ingestion pipeline, Vectorize embeddings, and D1 metadata schema',
      branch: 'main',
      commits: [
        {
          message: 'Add Python document chunker, YAML config, and D1 SQL schema',
          author: { name: 'Priya Raman', email: 'priya@example.com' },
          files: {
            'README.md':
              '# Realtime RAG Pipeline\n\nIngests markdown docs, generates embeddings, and indexes metadata in D1.\n',
            'config.yaml':
              'chunk_size: 512\nchunk_overlap: 64\nembedding_model: "@cf/baai/bge-base-en-v1.5"\nbatch_limit: 100\n',
            'pipeline/ingest.py':
              'from dataclasses import dataclass\n\n@dataclass\nclass Chunk:\n    doc_id: str\n    index: int\n    text: str\n\ndef split_markdown(doc_id: str, body: str, size: int = 512) -> list[Chunk]:\n    return [\n        Chunk(doc_id=doc_id, index=i, text=body[offset : offset + size])\n        for i, offset in enumerate(range(0, len(body), size))\n    ]\n',
            'pipeline/embeddings.py':
              'def normalize_vector(values: list[float]) -> list[float]:\n    norm = sum(v * v for v in values) ** 0.5\n    return [v / norm for v in values] if norm else values\n',
            'sql/schema.sql':
              'CREATE TABLE IF NOT EXISTS chunks (\n  id TEXT PRIMARY KEY,\n  doc_id TEXT NOT NULL,\n  chunk_index INTEGER NOT NULL,\n  content TEXT NOT NULL,\n  created_at DATETIME DEFAULT CURRENT_TIMESTAMP\n);\n\nCREATE INDEX idx_chunks_doc_id ON chunks(doc_id);\n',
          },
        },
      ],
      branches: {
        'feat/hybrid-rerank': {
          from: 0,
          commits: [
            {
              message: 'Add reciprocal rank fusion reranker for hybrid search',
              author: { name: 'Priya Raman', email: 'priya@example.com' },
              files: {
                'README.md':
                  '# Realtime RAG Pipeline\n\nIngests markdown docs, generates embeddings, and blends vector + keyword search with RRF reranking.\n',
                'config.yaml':
                  'chunk_size: 512\nchunk_overlap: 64\nembedding_model: "@cf/baai/bge-base-en-v1.5"\nbatch_limit: 100\nrerank_k: 60\n',
                'pipeline/ingest.py':
                  'from dataclasses import dataclass\n\n@dataclass\nclass Chunk:\n    doc_id: str\n    index: int\n    text: str\n\ndef split_markdown(doc_id: str, body: str, size: int = 512) -> list[Chunk]:\n    return [\n        Chunk(doc_id=doc_id, index=i, text=body[offset : offset + size])\n        for i, offset in enumerate(range(0, len(body), size))\n    ]\n',
                'pipeline/embeddings.py':
                  'def normalize_vector(values: list[float]) -> list[float]:\n    norm = sum(v * v for v in values) ** 0.5\n    return [v / norm for v in values] if norm else values\n\ndef rrf_score(rank: int, k: int = 60) -> float:\n    return 1.0 / (k + rank)\n',
                'sql/schema.sql':
                  'CREATE TABLE IF NOT EXISTS chunks (\n  id TEXT PRIMARY KEY,\n  doc_id TEXT NOT NULL,\n  chunk_index INTEGER NOT NULL,\n  content TEXT NOT NULL,\n  created_at DATETIME DEFAULT CURRENT_TIMESTAMP\n);\n\nCREATE INDEX idx_chunks_doc_id ON chunks(doc_id);\n',
              },
            },
          ],
        },
      },
    },
    'edge-image-resizer': {
      description: 'Rust WebAssembly image resize and WebP transcode Worker with benchmarks',
      branch: 'main',
      commits: [
        {
          message: 'Implement bilinear resize kernel and bench script',
          author: { name: 'Tomasz Kowalski', email: 'tomasz@example.com' },
          files: {
            'README.md':
              '# Edge Image Resizer\n\nFast Rust + WASM image resizing at the edge.\n\n```sh\n./scripts/bench.sh\n```\n',
            'Cargo.toml':
              '[package]\nname = "edge-image-resizer"\nversion = "0.4.2"\nedition = "2021"\n\n[dependencies]\nworker = "0.5"\nimage = { version = "0.25", default-features = false, features = ["png", "webp"] }\n',
            'src/lib.rs':
              'mod transform;\n\nuse worker::*;\n\n#[event(fetch)]\npub async fn main(req: Request, _env: Env, _ctx: Context) -> Result<Response> {\n    let width = transform::clamp_dimension(req.url()?.query());\n    Response::ok(format!("target_width={width}"))\n}\n',
            'src/transform.rs':
              'pub const MAX_WIDTH: u32 = 2048;\n\npub fn clamp_dimension(query: Option<&str>) -> u32 {\n    query\n        .and_then(|q| q.strip_prefix("w="))\n        .and_then(|raw| raw.parse::<u32>().ok())\n        .map(|w| w.clamp(64, MAX_WIDTH))\n        .unwrap_or(800)\n}\n',
            'scripts/bench.sh':
              '#!/usr/bin/env bash\nset -euo pipefail\ncargo test --release\necho "Benchmark complete"\n',
          },
        },
      ],
    },
    'webhook-router': {
      description: 'Go service for HMAC signature verification and fan-out webhook delivery',
      branch: 'main',
      commits: [
        {
          message: 'Add HMAC-SHA256 verifier, HTTP router, and container build',
          author: { name: 'Hannah Cho', email: 'hannah@example.com' },
          files: {
            'README.md':
              '# Webhook Router\n\nVerifies signed provider webhooks and fans out events to downstream queues.\n',
            'go.mod': 'module github.com/acme/webhook-router\n\ngo 1.23\n',
            'cmd/router/main.go':
              'package main\n\nimport (\n\t"log"\n\t"net/http"\n)\n\nfunc main() {\n\thttp.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {\n\t\tw.WriteHeader(http.StatusOK)\n\t\t_, _ = w.Write([]byte("ok"))\n\t})\n\tlog.Fatal(http.ListenAndServe(":8080", nil))\n}\n',
            'internal/verify.go':
              'package internal\n\nimport (\n\t"crypto/hmac"\n\t"crypto/sha256"\n\t"encoding/hex"\n)\n\nfunc VerifySignature(secret, payload []byte, sigHex string) bool {\n\tmac := hmac.New(sha256.New, secret)\n\tmac.Write(payload)\n\texpected := hex.EncodeToString(mac.Sum(nil))\n\treturn hmac.Equal([]byte(expected), []byte(sigHex))\n}\n',
            Dockerfile:
              'FROM golang:1.23-alpine AS build\nWORKDIR /src\nCOPY . .\nRUN go build -o /out/router ./cmd/router\n\nFROM scratch\nCOPY --from=build /out/router /router\nENTRYPOINT ["/router"]\n',
          },
        },
      ],
    },
    'design-tokens-kit': {
      description: 'Shared CSS custom properties, JSON token specs, and SVG swatch previews',
      branch: 'main',
      commits: [
        {
          message: 'Publish v2 neutral surface tokens and HTML/SVG preview sheet',
          author: { name: 'Sam Okafor', email: 'sam@example.com' },
          files: {
            'README.md':
              '# Design Tokens Kit\n\nSource-of-truth color, spacing, and typography tokens exported to CSS and JSON.\n',
            'tokens/colors.json':
              '{\n  "surface": {\n    "chrome": "#f5f5f5",\n    "canvas": "#ffffff",\n    "border": "#e5e5e5"\n  },\n  "brand": {\n    "orange": "#f6821f"\n  }\n}\n',
            'styles/theme.css':
              ':root {\n  --surface-chrome: #f5f5f5;\n  --surface-canvas: #ffffff;\n  --surface-border: #e5e5e5;\n  --brand-orange: #f6821f;\n}\n',
            'preview/index.html':
              '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <title>Token Preview</title>\n    <link rel="stylesheet" href="../styles/theme.css" />\n  </head>\n  <body>\n    <main>Surface &amp; brand tokens</main>\n  </body>\n</html>\n',
            'preview/swatch.svg':
              '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="56" viewBox="0 0 220 56">\n  <rect x="0" y="4" width="48" height="48" rx="8" fill="#f5f5f5" stroke="#e5e5e5"/>\n  <rect x="56" y="4" width="48" height="48" rx="8" fill="#ffffff" stroke="#e5e5e5"/>\n  <rect x="112" y="4" width="48" height="48" rx="8" fill="#171717"/>\n  <rect x="168" y="4" width="48" height="48" rx="8" fill="#f6821f"/>\n</svg>\n',
          },
        },
      ],
    },
    'customer-billing-reconciliation-pipeline-eu-central-production-v2': {
      description:
        'Long hyphenated repository name stress-test (65 chars) with SQL migrations and TypeScript jobs',
      branch: 'main',
      commits: [
        {
          message: 'Add nightly ledger reconciliation job and SQL audit view',
          author: { name: 'Elena Rostova', email: 'elena@example.com' },
          files: {
            'README.md':
              '# Customer Billing Reconciliation Pipeline (EU Central v2)\n\nNightly ledger reconciliation and invoice variance reporting.\n',
            'src/reconcile.ts':
              'export interface LedgerEntry {\n  invoiceId: string;\n  expectedCents: number;\n  settledCents: number;\n}\n\nexport function findDiscrepancies(entries: LedgerEntry[]): LedgerEntry[] {\n  return entries.filter((e) => e.expectedCents !== e.settledCents);\n}\n',
            'sql/audit_view.sql':
              'CREATE VIEW billing_variance AS\nSELECT invoice_id, expected_cents - settled_cents AS delta_cents\nFROM ledger_entries\nWHERE expected_cents != settled_cents;\n',
          },
        },
      ],
    },
    'platform_observability.telemetry_ingest.cloudflare_workers_edge_collector': {
      description:
        'Long underscored & dotted repository name stress-test (73 chars) with Go collector and YAML config',
      branch: 'main',
      commits: [
        {
          message: 'Initialize OTLP span collector and sampling configuration',
          author: { name: 'Samir Patel', email: 'samir@example.com' },
          files: {
            'README.md':
              '# Edge Telemetry Collector\n\nCollects OTLP traces and metrics from edge Workers.\n',
            'collector.yaml':
              'receivers:\n  otlp:\n    protocols:\n      http:\n        endpoint: 0.0.0.0:4318\nprocessors:\n  batch:\n    timeout: 5s\n',
            'main.go':
              'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("telemetry collector listening on :4318")\n}\n',
          },
        },
      ],
    },
  },
} satisfies Record<string, Record<string, MockRepoFixture>>;

const readme = (title: string, body: string) => ({
  message: `Add ${title}`,
  author: { name: 'Maya Chen', email: 'maya@example.com' },
  files: { 'README.md': `# ${title}\n\n${body}\n` },
});

/** More namespaces, so the repository list's namespace picker has something to pick. */
export const moreNamespaces = {
  'acme-research': {
    'eval-harness': { description: 'Scores agent runs against golden transcripts', commits: [readme('Eval harness', 'Golden transcripts and scorers.')] },
    'prompt-lab': { description: 'Prompt experiments, one branch per idea', commits: [readme('Prompt lab', 'One branch per experiment.')] },
  },
  'partner-shared': {
    'billing-sync': { description: 'Shared with a partner team', commits: [readme('Billing sync', 'Owned by the partner team.')] },
  },
} satisfies Record<string, Record<string, MockRepoFixture>>;
