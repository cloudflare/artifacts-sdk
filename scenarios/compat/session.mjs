import { build } from "esbuild";
import { resolve } from "node:path";
import { unlink } from "node:fs/promises";
const outfile = "./render-session.mjs";
await build({
  entryPoints: ["viewer.tsx"],
  platform: "node",
  format: "esm",
  bundle: true,
  external: ["react", "react-dom", "@testing-library/react"],
  jsx: "automatic",
  outfile,
  loader: { ".css": "empty" },
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  plugins: [
    {
      name: "resolve-kumo-utils",
      setup(builder) {
        builder.onResolve({ filter: /^\.\.\/\.\.\/utils\/(cn|link-provider)$/ }, () => ({
          path: resolve("node_modules/@cloudflare/kumo/dist/index.js"),
        }));
      },
    },
  ],
});
try {
  await import("./init.mjs");
} finally {
  await unlink(outfile);
}
