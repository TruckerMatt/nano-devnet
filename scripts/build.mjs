import { chmodSync, cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, "..");
const explorerSrc = join(rootDir, "src", "explorer");
const explorerDist = join(rootDir, "dist", "explorer");

mkdirSync(explorerDist, { recursive: true });

await build({
  entryPoints: [join(explorerSrc, "app.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  outfile: join(explorerDist, "app.js"),
});

for (const file of ["index.html", "styles.css"]) {
  cpSync(join(explorerSrc, file), join(explorerDist, file));
}

await build({
  entryPoints: [join(rootDir, "src", "index.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["nanocurrency-web", "ws"],
  outfile: join(rootDir, "dist", "index.js"),
});

const cliOut = join(rootDir, "dist", "cli.js");
await build({
  entryPoints: [join(rootDir, "src", "cli.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["nanocurrency-web", "ws"],
  banner: { js: "#!/usr/bin/env node" },
  outfile: cliOut,
});

try {
  chmodSync(cliOut, 0o755);
} catch {
  // Windows ignores chmod
}

console.log("Built nano-devnet successfully.");
