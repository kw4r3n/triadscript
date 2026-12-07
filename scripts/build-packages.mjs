#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSC_SCRIPT = join(ROOT, "node_modules", "typescript", "bin", "tsc");

const PACKAGES = [
  {
    dir: "core",
    handDts: [],
    extraCopy: [],
  },
  {
    dir: "sdl",
    handDts: ["index.d.ts"],
    skipEmit: ["native.ts"],
    extraCopy: [],
  },
  {
    dir: "std",
    handDts: ["node.d.ts", "browser.d.ts"],
    skipEmit: ["detmath.ts", "native.ts"],
    extraCopy: [],
  },
  {
    dir: "audio",
    handDts: ["web.d.ts", "sdl.d.ts"],
    extraCopy: [],
  },
  {
    dir: "display",
    handDts: ["web.d.ts", "sdl.d.ts"],
    extraCopy: [],
  },
  {
    dir: "compiler",
    handDts: [],
    extraCopy: [{ src: "c", dest: "c" }],
  },
];

function listSourceTsFiles(srcDir, skipEmit = []) {
  const skipSet = new Set(skipEmit);
  const out = [];
  for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    if (!ent.name.endsWith(".ts") || ent.name.endsWith(".d.ts")) continue;
    if (skipSet.has(ent.name)) continue;
    out.push(join(srcDir, ent.name));
  }
  out.sort();
  return out;
}

function rewriteRelativeTsSpecsToJs(dtsText) {
  return dtsText.replace(
    /(from\s+["']|import\s*\(\s*["'])(\.\.?\/[^"']+?)\.ts(["'])/g,
    "$1$2.js$3",
  );
}

for (const pkg of PACKAGES) {
  const pkgRoot = join(ROOT, "packages", pkg.dir);
  const srcDir = join(pkgRoot, "src");
  const distDir = join(pkgRoot, "dist");

  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  const tsFiles = listSourceTsFiles(srcDir, pkg.skipEmit);
  const tmpCfgPath = join(pkgRoot, ".tsconfig.build.json");
  const buildCfg = {
    compilerOptions: {
      target: "ES2024",
      lib: ["ES2024", "ESNext.Disposable"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noUncheckedIndexedAccess: true,
      allowImportingTsExtensions: true,
      rewriteRelativeImportExtensions: true,
      verbatimModuleSyntax: true,
      skipLibCheck: true,
      declaration: true,
      rootDir: "./src",
      outDir: "./dist",
      noEmit: false,
      types: ["node"],
    },
    files: tsFiles.map((f) => `./src/${basename(f)}`),
  };

  try {
    writeFileSync(tmpCfgPath, JSON.stringify(buildCfg, null, 2), "utf8");
    execFileSync(process.execPath, [TSC_SCRIPT, "-p", tmpCfgPath], {
      cwd: pkgRoot,
      stdio: "inherit",
    });
  } finally {
    rmSync(tmpCfgPath, { force: true });
  }

  for (const dtsName of pkg.handDts) {
    const srcDts = join(srcDir, dtsName);
    const destDts = join(distDir, dtsName);
    const rewritten = rewriteRelativeTsSpecsToJs(readFileSync(srcDts, "utf8"));
    writeFileSync(destDts, rewritten, "utf8");
  }

  // Ensure any remaining .d.ts files in dist/ also use .js relative specifiers.
  for (const ent of readdirSync(distDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".d.ts")) continue;
    const p = join(distDir, ent.name);
    const prev = readFileSync(p, "utf8");
    const next = rewriteRelativeTsSpecsToJs(prev);
    if (next !== prev) writeFileSync(p, next, "utf8");
  }

  for (const item of pkg.extraCopy) {
    const from = join(srcDir, item.src);
    const to = join(distDir, item.dest);
    if (existsSync(from)) {
      cpSync(from, to, { recursive: true });
    }
  }

  if (pkg.dir === "compiler") {
    const cliDist = join(distDir, "cli.js");
    const cliText = readFileSync(cliDist, "utf8");
    if (!cliText.startsWith("#!/usr/bin/env node")) {
      writeFileSync(cliDist, `#!/usr/bin/env node\n${cliText}`, "utf8");
    }
    if (process.platform !== "win32") chmodSync(cliDist, 0o755);
  }
}

console.log(`Built ${PACKAGES.length} packages.`);
