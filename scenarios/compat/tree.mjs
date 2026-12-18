// All Git writes use an ephemeral Miniflare binding on loopback.
import { Miniflare } from "miniflare";
import { build } from "esbuild";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import assert from "node:assert/strict";
import path from "node:path";
const workerSource = String.raw`
import { Effect } from "effect";
import { createBindingTransport } from "@cloudflare/artifacts/server";
import { makeArtifactsEffectClient } from "@cloudflare/artifacts/effect";
export default {
  async fetch(request, env) {
    const pathname = new URL(request.url).pathname;
    const calls = [];
    const proxy = {
      async get(name) {
        calls.push("get");
        const repo = await env.REPOS.get(name);
        return new Proxy(repo, {
          get(target, key) {
            if (key === "readTreeAtPath" && pathname.startsWith("/alias"))
              return async (opts) => {
                calls.push("alias->readTree(opts)");
                return target.readTree(opts);
              };
            const value = target[key];
            if (typeof value !== "function") return value;
            return (...args) => {
              calls.push(key === "readTree" ? "readTree(" + typeof args[0] + ")" : String(key));
              return value.apply(target, args);
            };
          },
        });
      },
    };
    const sdk = makeArtifactsEffectClient(
      createBindingTransport({ namespaces: { "my-repos": proxy } }),
    );
    let paths;
    try {
      paths = await Effect.runPromise(
        sdk.listFilePaths(
          "my-repos",
          "demo",
          { ref: "main" },
          pathname.endsWith("-capped") ? { maxTreeReads: 1 } : {},
        ),
      );
    } catch (e) {
      paths = { message: e.message, status: e.status };
    }
    const handle = await env.REPOS.get("demo");
    try {
      const direct = await handle.readTree({ ref: "main", recursive: true });
      return Response.json({ paths, calls, direct, readTreeAtPath: typeof handle.readTreeAtPath });
    } finally {
      handle[Symbol.dispose]();
    }
  },
};
`;
const contents = (
  await build({
    stdin: { contents: workerSource, resolveDir: process.cwd(), sourcefile: "mf-worker.js" },
    format: "esm",
    bundle: true,
    platform: "browser",
    write: false,
  })
).outputFiles[0].text;
const root = await fs.mkdtemp(path.join(process.cwd(), "check-"));
const mf = new Miniflare({
  host: "127.0.0.1",
  cf: false,
  enableDevRegistry: false,
  resourcePersistencePath: root,
  telemetry: { enabled: false },
  workers: [
    {
      config: {
        name: "probe",
        compatibilityDate: "2026-12-16",
        manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents } } },
        env: { REPOS: { type: "artifacts", namespace: "my-repos" } },
      },
    },
  ],
});
try {
  const env = await mf.getBindings();
  const { remote, token } = await env.REPOS.create("demo", { setDefaultBranch: "main" });
  const target = new URL(remote);

  assert.ok(["localhost", "127.0.0.1"].includes(target.hostname));
  const cwd = path.join(root, "git-test");
  await fs.mkdir(path.join(cwd, "src"), { recursive: true });
  const git = async (...args) =>
    promisify(execFile)("git", args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: "Authorization: Bearer " + token,
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    });
  await fs.writeFile(path.join(cwd, "src", "app.ts"), "Hello");
  await git("init", "-b", "main");
  await git("add", "src");
  await git("commit", "-m", "initial");
  await git("push", remote, "HEAD:main");
  for (const via of ["native", "alias", "native-capped", "alias-capped"]) {
    const response = await mf.dispatchFetch("http://localhost/" + via);
    assert.equal(response.status, 200);
    const data = await response.json();
    const { calls, paths, direct, readTreeAtPath } = data;
    assert.equal(readTreeAtPath, "undefined");
    assert.deepEqual(
      direct.entries.map((entry) => entry.path),
      ["src", "src/app.ts"],
    );
    const counts = (label) => calls.filter((method) => method === label).length;
    assert.equal(counts("get"), counts("Symbol(Symbol.dispose)"));
    assert.deepEqual(paths, ["src/app.ts"]);
    if (via.startsWith("native")) assert.equal(counts("readTree(object)"), 1);
    if (via.startsWith("alias")) assert.equal(counts("alias->readTree(opts)"), 1);
    console.log({ via, paths, calls });
  }
} finally {
  await mf.dispose();
  await fs.rm(root, { recursive: true, force: true });
}
