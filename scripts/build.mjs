import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function main() {
  fs.mkdirSync(path.join(rootDir, "dist"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "out"), { recursive: true });
  fs.writeFileSync(path.join(rootDir, "out", "package.json"), '{"type":"module"}\n', "utf8");

  // 1. Zero-dependency bundled VS Code / Cursor / Windsurf CommonJS extension entrypoint
  await esbuild.build({
    entryPoints: [path.join(rootDir, "src", "extension.ts")],
    outfile: path.join(rootDir, "dist", "extension.js"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    external: ["vscode"],
    sourcemap: false,
    minify: false,
    legalComments: "none",
  });

  // 2. Standalone ESM module outputs in out/ for direct Node test runner imports
  await esbuild.build({
    entryPoints: [
      path.join(rootDir, "src", "gitDiff.ts"),
      path.join(rootDir, "src", "localCheck.ts"),
      path.join(rootDir, "src", "client.ts"),
      path.join(rootDir, "src", "certificateHtml.ts"),
    ],
    outdir: path.join(rootDir, "out"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    external: ["vscode"],
    sourcemap: false,
    minify: false,
    legalComments: "none",
  });

  console.log("Built dist/extension.js and out/*.js");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
