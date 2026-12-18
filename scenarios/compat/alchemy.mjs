import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import { createBindingTransport } from "@cloudflare/artifacts/server";
import { createArtifactsClient } from "@cloudflare/artifacts";
import { layerProgram } from "./worker.ts";
import { makeArtifactsEffectClient } from "@cloudflare/artifacts/effect";
import assert from "node:assert/strict";

const calls = [];
const hash = "1".repeat(40),
  root = "a".repeat(40),
  src = "b".repeat(40),
  file = "c".repeat(40);
const metadata = { name: "test", email: "test@example.invalid" };
const commit = {
  hash,
  treeHash: root,
  message: "add file",
  author: metadata,
  committer: metadata,
  parents: [],
  authoredAt: 0,
  committedAt: 0,
};
const tree = { name: "src", type: "tree", mode: "040000", hash: src };
const blob = { name: "app.ts", type: "blob", mode: "100644", hash: file };
const fake = {
  async get(name) {
    calls.push(["get", name]);
    return {
      async listRefs() {
        calls.push(["listRefs"]);
        return {
          head: { target: "refs/heads/main", hash },
          refs: [{ name: "refs/heads/main", hash, shortName: "main", kind: "branch" }],
        };
      },
      async log(opts) {
        calls.push(["log", opts]);
        return [commit];
      },
      async readCommit(hash) {
        calls.push(["readCommit", hash]);
        return commit;
      },
      async readTree(input) {
        calls.push(["readTree", input]);
        if (typeof input === "string")
          return input === root ? [tree] : input === src ? [blob] : null;
        return {
          truncated: false,
          entries: [
            { ...tree, path: "src" },
            { ...blob, path: "src/app.ts" },
          ],
          treeHash: root,
        };
      },
      [Symbol.dispose]() {
        calls.push(["dispose"]);
      },
    };
  },
};
const env = {};
const host = {
  bind: (name, val) =>
    Effect.sync(() => {
      calls.push(["bind", name, val]);
    }),
};
const Repos = Cloudflare.Artifacts.Namespace("Repos", { namespace: "my-repos" });
const build = Effect.gen(function* () {
  const marker = yield* Repos;
  const client = yield* Cloudflare.Artifacts.ReadWriteNamespace(marker);
  return Effect.gen(function* () {
    const binding = yield* client.raw;
    assert.equal(binding, fake);
    const transport = createBindingTransport({ namespaces: { [marker.namespace]: binding } });
    const sdk = makeArtifactsEffectClient(transport);
    const refs = yield* layerProgram(client, marker.namespace);
    const promised = yield* Effect.promise(() => createArtifactsClient({ transport }).listRefs(marker.namespace, "demo"));
    assert.deepEqual(promised, refs);
    const paths = yield* sdk.listFilePaths(marker.namespace, "demo", { ref: "main" });
    return { refs, paths };
  });
}).pipe(
  Effect.provide(Cloudflare.Artifacts.ReadWriteNamespaceBinding),
  Effect.provideService(Cloudflare.Worker.Self, host),
  Effect.provideService(Cloudflare.WorkerEnvironment, env),
);
const run = await Effect.runPromise(build);
env.Repos = fake;
const result = await Effect.runPromise(run);
assert.equal(calls.filter(([method]) => method === "listRefs").length, 2);
assert.deepEqual(result.paths, ["src/app.ts"]);
assert.equal(result.refs.defaultBranch, "main");
assert.equal(
  calls.filter((c) => c[0] === "dispose").length,
  calls.filter((c) => c[0] === "get").length,
);
