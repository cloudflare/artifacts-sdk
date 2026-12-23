import { Effect } from "effect";
import { createArtifactsClient, createArtifactsLoaders } from "@cloudflare/artifacts";
import { createBindingTransport } from "@cloudflare/artifacts/server";

const namespace = "my-repos";
const repo = "demo";
const path = "src/app.ts";
const target = { namespace, repo };
const branch = "refs/heads/main";
const clientFor = (binding) =>
  createArtifactsClient({ transport: createBindingTransport({ namespaces: { [namespace]: binding } }) });

async function readDirect(handle, ref) {
  const [tip] = await handle.log({ ref });
  return { hash: tip.hash, text: await (await handle.readFile({ ref, path })).text() };
}

async function readClient(app, ref) {
  const { items } = await app.commits({ ref });
  return { hash: items[0].hash, text: await app.fileText({ ref, path }) };
}

async function readSnapshot(view) {
  return { hash: view.hash, text: (await view.getFile(path)).file.contents };
}

async function failureCode(request) {
  try {
    await request;
  } catch (error) {
    return error.numericCode ?? error.code;
  }
  throw new Error("Missing repository unexpectedly succeeded");
}

// Reuse one SDK client and one snapshot across the two requests. Every
// binding handle belongs to its own request and is disposed before return.
let live;
let pinned;
export async function revisions(url, binding) {
  const handle = await binding.get(repo);
  try {
    live ??= clientFor(binding).repo(namespace, repo);
    const direct = await readDirect(handle, "main");
    const current = {
      hash: (await live.commits({ ref: branch })).items[0].hash,
      text: await live.fileText({ ref: "HEAD", path }),
    };
    pinned ??= await live.snapshot(branch);
    const result = { direct, live: current, pinned: await readSnapshot(pinned) };
    const ref = url.searchParams.get("prefix");
    if (!ref) return Response.json(result);

    // Warm only the immutable commit cache before asking for the branch.
    const client = clientFor(binding);
    const app = client.repo(namespace, repo);
    await app.commits({ ref: "main" });
    const loaders = createArtifactsLoaders(client);
    const named = {
      direct: await readDirect(handle, ref),
      cold: await readClient(clientFor(binding).repo(namespace, repo), ref),
      warm: await readClient(app, ref),
      effect: {
        hash: (await Effect.runPromise(client.effect.listCommits(namespace, repo, { ref }))).items[0].hash,
        text: await Effect.runPromise(client.effect.getFileText(namespace, repo, { ref, path })),
      },
      loader: {
        hash: (await loaders.commits({ ...target, ref, offset: 0 })).items[0].hash,
        text: (await loaders.file({ ...target, ref, path })).file.contents,
      },
      snapshot: await readSnapshot(await app.snapshot(ref)),
    };
    const empty = [];
    for (const options of [{ ref: "deadbeef" }, { ref: "missing" }, { ref: "refs/heads/missing" }, { ref: "main", offset: 2 }]) {
      empty.push({
        ref: options.ref,
        direct: await handle.log(options),
        sdk: await app.commits(options),
        loader: await loaders.commits({ ...target, offset: 0, ...options }),
      });
    }
    const gone = { namespace, repo: "gone", ref: "main", offset: 0 };
    const errors = {
      direct: await failureCode(binding.get(gone.repo)),
      sdk: await failureCode(client.repo(namespace, gone.repo).commits()),
      loader: await failureCode(loaders.commits(gone)),
    };
    return Response.json({ ...result, named, empty, errors });
  } finally {
    handle[Symbol.dispose]();
  }
}
