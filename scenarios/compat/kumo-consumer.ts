import type { useArtifactsLoaders } from "@cloudflare/artifacts/react";
import type { ArtifactsProps } from "./node_modules/@cloudflare/kumo/dist/blocks-source/artifacts/artifacts-types";
declare const loaders: ReturnType<typeof useArtifactsLoaders>;
export const props: ArtifactsProps = { ...loaders };
