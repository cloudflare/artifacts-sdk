import * as Cloudflare from "@alchemy.run/cloudflare";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Artifacts from "@alchemy.run/cloudflare/Artifacts";
import { Effect, Layer } from "effect";
import {
  ArtifactsService,
  makeArtifactsLayer,
  makeTransportLayer,
  makeArtifactsEffectClient,
} from "@cloudflare/artifacts/effect";
import { createBindingTransport } from "@cloudflare/artifacts/server";
// This example exposes refs for a single public demo repo. Check the caller
// before resolving the binding when serving restricted data.
const Repos = Artifacts.Namespace("Repos", { namespace: "my-repos" });
export const layerProgram = (client: Artifacts.ReadWriteNamespaceClient, namespace: string) =>
  Effect.gen(function* () {
    const binding = yield* client.raw;
    const transport = createBindingTransport({ refsFallback: "none", namespaces: { [namespace]: binding } });
    const sdk = makeArtifactsLayer().pipe(Layer.provide(makeTransportLayer(transport)));
    return yield* Effect.gen(function* () {
      const service = yield* ArtifactsService;
      return yield* service.listRefs(namespace, "demo");
    }).pipe(Effect.provide(sdk));
  });
export default class Worker extends Cloudflare.Worker<Worker>()(
  "Api",
  { main: import.meta.url },
  Effect.gen(function* () {
    const marker = yield* Repos;
    const client = yield* Artifacts.ReadWriteNamespace(marker);
    return {
      fetch: Effect.gen(function* () {
        const binding = yield* client.raw;
        const sdk = makeArtifactsEffectClient(
          createBindingTransport({
            refsFallback: "none",
            namespaces: { [marker.namespace]: binding },
          }),
        );
        const refs = yield* sdk.listRefs(marker.namespace, "demo");
        return yield* HttpServerResponse.json(refs);
      }).pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 500 })))),
    };
  }).pipe(Effect.provide(Artifacts.ReadWriteNamespaceBinding)),
) {}
