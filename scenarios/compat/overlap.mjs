import { Miniflare } from "miniflare";
import { build } from "esbuild";
import assert from "node:assert/strict";
const contents = (
  await build({
    entryPoints: ["demo.worker.mjs"],
    bundle: true,
    format: "esm",
    write: false,
    platform: "browser",
    target: "esnext",
    conditions: ["worker", "browser"],
  })
).outputFiles[0].text;
for (const shared of [false, true])
  for (const abort of [false, true]) {
    let started;
    let calls = 0;
    const waiting = new Promise((r) => {
      started = r;
    });
    const mf = new Miniflare({
      cf: false,
      host: "127.0.0.1",
      enableDevRegistry: false,
      telemetry: { enabled: false },
      workers: [
        {
          config: {
            name: "refs",
            compatibilityDate: "2026-12-01",
            manifest: {
              mainModule: "worker.js",
              modules: { "worker.js": { type: "esm", contents } },
            },
          },
          dev: {
            outboundService: {
              type: "fetcher",
              handler: async () => {
                calls++;
                started();
                await new Promise((r) => setTimeout(r, 450));
                return Response.json({
                  success: true,
                  errors: [],
                  messages: [],
                  result: {
                    defaultBranch: "main",
                    branches: [{ name: "main", hash: "a".repeat(40) }],
                    tags: [],
                  },
                });
              },
            },
          },
        },
      ],
    });
    try {
      const base = "http://app.test/demo?" + (shared ? "shared=true" : "single=true");
      async function read(url) {
        const result = await mf.dispatchFetch(url);
        const text = await result.text();
        if (result.status === 200) assert.equal(JSON.parse(text).defaultBranch, "main");
        return result.status;
      }
      const a = read(base + (abort ? "&abort=1" : ""));
      await Promise.race([waiting, a]);
      const b = read(base);
      const pair = await Promise.race([
        Promise.all([a, b]),
        new Promise((r) => setTimeout(() => r("timeout"), 3500).unref()),
      ]);
      console.log({ shared, abort, calls, pair });
      assert.equal(calls, 2);
      assert.deepEqual(pair, [abort ? 400 : 200, 200]);
    } finally {
      await mf.dispose();
    }
  }
