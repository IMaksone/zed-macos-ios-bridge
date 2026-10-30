#!/usr/bin/env node
/**
 * Bundle the three runtime entrypoints into dependency-free single files
 * (node_modules are inlined; runtime needs only node itself).
 *
 *   node scripts/bundle.mjs   →  bundles/{acp-proxy,acp-log,daemon}.js
 */
import { build } from "esbuild";
import { mkdirSync } from "node:fs";

const OUT = new URL("../bundles/", import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

const entries = [
  ["packages/bridge/dist/bin/acp-proxy.js", "acp-proxy"],
  ["packages/bridge/dist/bin/acp-log.js", "acp-log"],
  ["packages/daemon/dist/src/main.js", "daemon"],
];

for (const [input, name] of entries) {
  const result = await build({
    entryPoints: [input],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: `${OUT}${name}.js`,
    legalComments: "none",
    metafile: true,
    logLevel: "warning",
    banner: {
      // bundled CJS deps may call require() at runtime (e.g. require("node:events"))
      js: "import { createRequire as __zorCreateRequire } from 'node:module'; const require = __zorCreateRequire(import.meta.url);",
    },
  });
  const kb = Object.values(result.metafile.outputs).reduce((acc, o) => acc + o.bytes, 0);
  console.log(`bundles/${name}.js  (${(kb / 1024).toFixed(0)} KB)`);
}
