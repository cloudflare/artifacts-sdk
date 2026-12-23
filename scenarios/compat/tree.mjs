// All Git writes use an ephemeral Miniflare binding on loopback.
import { Miniflare } from "miniflare";
import { build } from "esbuild";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import assert from "node:assert/strict";
import path from "node:path";
// The workspace version of Miniflare supports hash-only tree reads. The
// packed consumer suite also exercises the newer recursive tree overload.
const revisionsOnly = process.argv.includes("--revisions-only");
const workerSource = String.raw`
import { Effect } from "effect";
import { revisions } from "./revisions.worker.mjs";
import { createBindingTransport } from "@cloudflare/artifacts/server";
import { makeArtifactsEffectClient } from "@cloudflare/artifacts/effect";
export default {
  async fetch(request, env) {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/revisions") return revisions(new URL(request.url), env.REPOS);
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
    stdin: { contents: workerSource, resolveDir: import.meta.dirname, sourcefile: "mf-worker.js" },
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
        compatibilityDate: revisionsOnly ? "2026-12-08" : "2026-12-16",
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
  const treeCases = revisionsOnly ? [] : ["native", "alias", "native-capped", "alias-capped"];
  for (const via of treeCases) {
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

  const readRevisions = async (query = "") => {
    const response = await mf.dispatchFetch("http://localhost/revisions" + query);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return JSON.parse(body);
  };
  const before = await readRevisions();
  const first = (await git("rev-parse", "HEAD")).stdout.trim();
  assert.equal(before.direct.hash, first);
  assert.equal(before.direct.text, "Hello");
  assert.deepEqual(before.live, before.direct);
  assert.deepEqual(before.pinned, before.direct);

  // Give the new tip a branch name that looks like the old commit.
  const prefix = first.slice(0, 7);
  await fs.writeFile(path.join(cwd, "src", "app.ts"), "After push");
  await git("add", "src");
  await git("commit", "-m", "second");
  await git("branch", prefix);
  await git("push", remote, "HEAD:refs/heads/main", "refs/heads/" + prefix + ":refs/heads/" + prefix);

  const after = await readRevisions("?prefix=" + prefix);
  const second = (await git("rev-parse", "HEAD")).stdout.trim();
  assert.deepEqual(after.direct, { hash: second, text: "After push" });
  assert.deepEqual(after.live, after.direct);
  assert.deepEqual(after.pinned, before.direct);
  assert.deepEqual(after.named.direct, after.direct);
  for (const key of ["cold", "warm", "effect", "loader", "snapshot"]) {
    assert.deepEqual(after.named[key], after.named.direct, key);
  }
  for (const { ref, direct, sdk, loader } of after.empty) {
    assert.deepEqual(direct, [], ref);
    assert.deepEqual(sdk, { items: direct, hasMore: false }, ref);
    assert.deepEqual(loader, sdk, ref);
  }
  assert.equal(after.errors.direct, 10200);
  assert.equal(after.errors.sdk, after.errors.direct);
  assert.equal(after.errors.loader, after.errors.direct);
  console.log("Binding parity passed for moving refs, pinned snapshots, hexadecimal branch names and empty logs");
} finally {
  await mf.dispose();
  await fs.rm(root, { recursive: true, force: true });
}
