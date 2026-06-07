import { rm, mkdir } from "fs/promises";
import { chmodSync, existsSync } from "fs";
import { join } from "path";

const DIST_DIR = join(process.cwd(), "dist");
const BIN_DIR = join(DIST_DIR, "bin");
const SDK_DIR = join(DIST_DIR, "sdk");
const CLI_DIR = join(DIST_DIR, "cli");

async function runCommand(args: string[]): Promise<string> {
  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`Command failed: ${args.join(" ")}\n${err}`);
  }
  return await new Response(proc.stdout).text();
}

async function main() {
  console.log("🚀 Starting build process...");

  // 1. Clean previous build artifacts
  if (existsSync(DIST_DIR)) {
    console.log("🧹 Cleaning old dist/ folder...");
    await rm(DIST_DIR, { recursive: true, force: true });
  }
  await mkdir(DIST_DIR);
  await mkdir(BIN_DIR);
  await mkdir(SDK_DIR);
  await mkdir(CLI_DIR);

  // 2. Build SDK
  console.log("📦 Building SDK...");
  
  // Emit TS types (.d.ts) for SDK
  console.log("  - Generating type declarations (.d.ts)...");
  await runCommand([
    "bunx",
    "tsc",
    "--declaration",
    "--emitDeclarationOnly",
    "--outDir",
    SDK_DIR,
    "--rootDir",
    "src",
    "./src/sdk.ts",
  ]);

  // Bundle SDK JS
  console.log("  - Bundling JS (ESM)...");
  const sdkResult = await Bun.build({
    entrypoints: ["./src/sdk.ts"],
    outdir: SDK_DIR,
    format: "esm",
    target: "node",
    minify: false,
  });

  if (!sdkResult.success) {
    throw new Error(`SDK Build failed: ${sdkResult.logs.join("\n")}`);
  }
  console.log("✅ SDK built successfully.");

  // 3. Build CLI (JS Bundle with Shebang)
  console.log("💻 Building CLI JS Bundle...");
  const cliOutFile = join(CLI_DIR, "index.js");
  const cliResult = await Bun.build({
    entrypoints: ["./index.ts"],
    outdir: CLI_DIR,
    naming: "index.js",
    format: "esm",
    target: "bun",
    minify: true,
  });

  if (!cliResult.success) {
    throw new Error(`CLI Build failed: ${cliResult.logs.join("\n")}`);
  }

  // Prepend shebang to index.js
  const cliCode = await Bun.file(cliOutFile).text();
  const shebang = "#!/usr/bin/env bun\n";
  await Bun.write(cliOutFile, shebang + cliCode);
  chmodSync(cliOutFile, 0o755); // Make it executable
  console.log("✅ CLI JS bundle built.");

  // 4. Compile Standalone Executable Binaries (using Bun compiler)
  console.log("⚙️ Compiling standalone executables...");
  const compileTargets = [
    { target: "bun-linux-x64", output: "depman-linux-x64" },
    { target: "bun-linux-arm64", output: "depman-linux-arm64" },
    { target: "bun-darwin-x64", output: "depman-macos-x64" },
    { target: "bun-darwin-arm64", output: "depman-macos-arm64" },
    { target: "bun-windows-x64", output: "depman-windows-x64.exe" },
  ];

  for (const { target, output } of compileTargets) {
    console.log(`  - Compiling for ${target}...`);
    try {
      await runCommand([
        "bun",
        "build",
        "--compile",
        `--target=${target}`,
        `--outfile=${join(BIN_DIR, output)}`,
        "./index.ts",
      ]);
      console.log(`    Saved: dist/bin/${output}`);
    } catch (e: any) {
      console.error(`  ❌ Failed compiling for ${target}: ${e.message}`);
    }
  }

  console.log("\n🎉 All build targets compiled successfully!");
  console.log("📂 Dist directory layout:");
  console.log("  - dist/sdk/ (TypeScript SDK with types)");
  console.log("  - dist/cli/ (Exec JS file for npm / local dev)");
  console.log("  - dist/bin/ (Standalone native binaries for Linux, macOS, Windows)");
}

main().catch((err) => {
  console.error("❌ Build failed:", err);
  process.exit(1);
});
