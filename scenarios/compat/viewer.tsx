import assert from "node:assert/strict";
import { render } from "@testing-library/react";
import { ArtifactsProvider, useArtifactsLoaders } from "@cloudflare/artifacts/react";
import { Artifacts } from "./node_modules/@cloudflare/kumo/dist/blocks-source/artifacts/artifacts.tsx";
function Repos() {
  return <Artifacts {...useArtifactsLoaders()} />;
}
const calls = [];
let viewer = "alice-only";
globalThis.fetch = async (input) => {
  calls.push([viewer, String(input)]);
  return Response.json({
    success: true,
    messages: [],
    errors: [],
    result: [{ name: viewer, description: "test fixture", last_push_at: null }],
  });
};
const renderAs = (sessionKey) => (
  <ArtifactsProvider baseUrl="/api/artifacts" namespace="acme" sessionKey={sessionKey}>
    <Repos />
  </ArtifactsProvider>
);
const view = render(renderAs("A"));
await view.findByText("alice-only");
viewer = "bob-only";
view.rerender(renderAs("B"));
assert.equal(view.container.textContent.includes("alice-only"), false);
await view.findByText("bob-only");
assert.deepEqual(calls.map(([user]) => user), ["alice-only", "bob-only"]);
view.unmount();
