// Bundles the TUI (tui/app.tsx, with Ink and React) into dist/tui.mjs: one file, so the published package still
// installs no dependency. The licences of what it embeds go beside it.

import { build } from "esbuild";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const r = await build({
  absWorkingDir: here, entryPoints: ["tui/app.tsx"], outfile: "dist/tui.mjs", bundle: true, platform: "node", format: "esm", target: "node20",
  jsx: "automatic", minify: true, legalComments: "none", metafile: true, logLevel: "warning",
  define: { "process.env.NODE_ENV": '"production"' },
  // Ink's debugging client (DEV=true), which nobody installs: an empty module, or the bundle could not load
  plugins: [{ name: "no-devtools", setup(b) {
    b.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: "react-devtools-core", namespace: "empty" }));
    b.onLoad({ filter: /.*/, namespace: "empty" }, () => ({ contents: "export default {};" }));
  } }],
  // CommonJS packages in an ES module bundle still call require()
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});

const dirs = new Set();
for (const f of Object.keys(r.metafile.inputs)) {
  const m = f.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (m) dirs.add(m[1]);
}
const parts = [...dirs].sort().map((d) => {
  const pkg = JSON.parse(readFileSync(join(here, d, "package.json"), "utf8"));
  const file = readdirSync(join(here, d)).find((n) => /^licen[cs]e/i.test(n));
  return `${pkg.name} ${pkg.version} (${pkg.license || "see below"})\n\n${file && existsSync(join(here, d, file)) ? readFileSync(join(here, d, file), "utf8").trim() : `Licence: ${pkg.license}`}`;
});
writeFileSync(join(here, "dist", "tui-licenses.txt"), `dist/tui.mjs embeds these packages:\n\n${parts.join(`\n\n${"-".repeat(80)}\n\n`)}\n`);
