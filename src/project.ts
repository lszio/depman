import { readdir, stat } from "fs/promises";
import { join, relative, resolve } from "path";
import { existsSync } from "fs";

export function safeParseJson(text: string): any {
  // Remove multi-line comments
  let cleaned = text.replace(/\/\*[\s\S]*?\*\//g, "");
  // Remove single line comments (keeping URLs safe)
  cleaned = cleaned.split("\n").map(line => {
    const idx = line.indexOf("//");
    if (idx === -1) return line;
    const before = line.substring(0, idx);
    if (before.match(/https?:$/)) {
      return line;
    }
    return before;
  }).join("\n");
  // Remove trailing commas
  cleaned = cleaned.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(cleaned);
}

export interface DependencyInfo {
  name: string;
  type: "prod" | "dev" | "peer" | "transitive";
  declaredVersion?: string;
  installedVersion?: string;
  importedBy: string[];
  dependencies: string[];
}

export interface ProjectInfo {
  path: string;
  name: string;
  packageManager: "npm" | "yarn" | "bun" | "pnpm" | "unknown";
  dependencies: Record<string, DependencyInfo>;
}

/**
 * Scans directories recursively for package.json to find projects.
 */
export async function scanWorkspaces(roots: string[]): Promise<string[]> {
  const projects: string[] = [];
  const visited = new Set<string>();

  async function scan(dir: string) {
    const absDir = resolve(dir);
    if (visited.has(absDir)) return;
    visited.add(absDir);

    let files: string[];
    try {
      files = await readdir(absDir);
    } catch (e) {
      return;
    }

    if (files.includes("package.json")) {
      projects.push(absDir);
    }

    for (const file of files) {
      if (
        file === "node_modules" ||
        file === ".git" ||
        file === "dist" ||
        file === "build" ||
        file === ".next" ||
        file === "coverage"
      ) {
        continue;
      }

      const fullPath = join(absDir, file);
      try {
        const s = await stat(fullPath);
        if (s.isDirectory()) {
          await scan(fullPath);
        }
      } catch (e) {
        // Ignore stats errors
      }
    }
  }

  for (const root of roots) {
    await scan(root);
  }

  return projects;
}

/**
 * Parses bun.lock (JSON format in newer Bun versions)
 */
async function parseBunLock(lockPath: string): Promise<Record<string, { version: string; deps: string[] }>> {
  const resolved: Record<string, { version: string; deps: string[] }> = {};
  try {
    const text = await Bun.file(lockPath).text();
    const data = safeParseJson(text);
    if (data.packages) {
      for (const [key, val] of Object.entries(data.packages)) {
        // Format of val: [ "name@version", "", { dependencies: { ... } }, "integrity" ]
        if (Array.isArray(val) && val.length > 0) {
          const id = val[0];
          const atIdx = id.lastIndexOf("@");
          if (atIdx > 0) {
            const name = id.substring(0, atIdx);
            const version = id.substring(atIdx + 1);
            const detailObj = val[2] || {};
            const deps = detailObj.dependencies ? Object.keys(detailObj.dependencies) : [];
            resolved[name] = { version, deps };
          }
        }
      }
    }
  } catch (e) {
    // Ignore error
  }
  return resolved;
}

/**
 * Parses package-lock.json
 */
async function parsePackageLock(lockPath: string): Promise<Record<string, { version: string; deps: string[] }>> {
  const resolved: Record<string, { version: string; deps: string[] }> = {};
  try {
    const text = await Bun.file(lockPath).text();
    const data = safeParseJson(text);

    // v2/v3 support
    if (data.packages) {
      for (const [key, val] of Object.entries<any>(data.packages)) {
        if (!key) continue;
        // Key is node_modules/lodash or node_modules/sub/node_modules/lodash
        const parts = key.split("node_modules/");
        const name = parts[parts.length - 1];
        if (name && val.version) {
          const deps = val.dependencies ? Object.keys(val.dependencies) : [];
          resolved[name] = { version: val.version, deps };
        }
      }
    } 
    // v1 fallback
    else if (data.dependencies) {
      const parseV1Deps = (depsObj: any) => {
        for (const [name, val] of Object.entries<any>(depsObj)) {
          if (val && val.version) {
            const deps = val.requires ? Object.keys(val.requires) : [];
            resolved[name] = { version: val.version, deps };
            if (val.dependencies) {
              parseV1Deps(val.dependencies);
            }
          }
        }
      };
      parseV1Deps(data.dependencies);
    }
  } catch (e) {
    // Ignore
  }
  return resolved;
}

/**
 * Parses yarn.lock (runs regex on yarn.lock content)
 */
async function parseYarnLock(lockPath: string): Promise<Record<string, { version: string; deps: string[] }>> {
  const resolved: Record<string, { version: string; deps: string[] }> = {};
  try {
    const text = await Bun.file(lockPath).text();
    const lines = text.split(/\r?\n/);

    let currentNames: string[] = [];
    let currentVersion = "";
    let currentDeps: string[] = [];
    let inDependencies = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const indent = line.search(/\S/);

      if (indent === 0) {
        // Start of a new block
        // Save previous block
        if (currentNames.length > 0 && currentVersion) {
          for (const name of currentNames) {
            resolved[name] = { version: currentVersion, deps: [...currentDeps] };
          }
        }

        // Reset
        currentNames = [];
        currentVersion = "";
        currentDeps = [];
        inDependencies = false;

        // Parse package name(s)
        // Format: "lodash@^4.17.21", "lodash@npm:^4.17.21", "foo@^1.0.0, bar@^1.0.0":
        const header = trimmed.endsWith(":") ? trimmed.slice(0, -1) : trimmed;
        const parts = header.split(",");
        for (const part of parts) {
          let cleanPart = part.trim().replace(/['"]/g, "");
          // Remove version selector
          let name = "";
          if (cleanPart.startsWith("@")) {
            const atIdx = cleanPart.indexOf("@", 1);
            name = atIdx === -1 ? cleanPart : cleanPart.substring(0, atIdx);
          } else {
            const atIdx = cleanPart.indexOf("@");
            name = atIdx === -1 ? cleanPart : cleanPart.substring(0, atIdx);
          }
          // Yarn berry might have e.g. "lodash@npm:4.17.21" or "lodash@workspace:."
          if (name.includes(":") && !name.startsWith("@")) {
            name = name.split(":")[0] ?? "";
          }
          if (name && !currentNames.includes(name)) {
            currentNames.push(name);
          }
        }
      } else if (indent > 0) {
        if (trimmed.startsWith("version ") || trimmed.startsWith("version:")) {
          currentVersion = trimmed.replace("version", "").replace(/[:'"]/g, "").trim();
        } else if (trimmed.startsWith("dependencies:") || trimmed.startsWith("optionalDependencies:")) {
          inDependencies = true;
        } else if (inDependencies) {
          // If we are in dependencies block, look for indented lines
          // If the indentation drops back to less than current level of dependencies, we might exit,
          // but we can check if it's key-value like.
          const match = trimmed.match(/^"?(#[^"]+|[^":\s]+)"?\s+["']?[^"'\s]+["']?$/);
          if (match) {
            let depName = match[1] ?? "";
            if (depName.startsWith("@") && depName.includes("@", 1)) {
              // Scoped
            }
            if (depName) {
              currentDeps.push(depName);
            }
          } else {
            // Yarn berry format: "pkg": "version"
            const matchBerry = trimmed.match(/^"?(#[^"]+|[^":\s]+)"?:\s*.*$/);
            if (matchBerry) {
              const depName = matchBerry[1] ?? "";
              if (depName) {
                currentDeps.push(depName);
              }
            }
          }
        }
      }
    }

    // Save last
    if (currentNames.length > 0 && currentVersion) {
      for (const name of currentNames) {
        resolved[name] = { version: currentVersion, deps: [...currentDeps] };
      }
    }
  } catch (e) {
    // Ignore
  }
  return resolved;
}

/**
 * Scan node_modules for installed packages.
 */
async function scanNodeModules(dir: string): Promise<Record<string, { version: string; deps: string[] }>> {
  const resolved: Record<string, { version: string; deps: string[] }> = {};
  const nodeModulesPath = join(dir, "node_modules");

  if (!existsSync(nodeModulesPath)) return resolved;

  async function scan(currentDir: string, prefix = "") {
    let files: string[];
    try {
      files = await readdir(currentDir);
    } catch (e) {
      return;
    }

    for (const file of files) {
      if (file.startsWith(".")) continue;

      const fullPath = join(currentDir, file);
      let s;
      try {
        s = await stat(fullPath);
      } catch (e) {
        continue;
      }

      if (s.isDirectory()) {
        if (file.startsWith("@")) {
          // Scoped packages directory
          await scan(fullPath, file + "/");
        } else {
          const pkgName = prefix + file;
          const pkgJsonPath = join(fullPath, "package.json");
          if (existsSync(pkgJsonPath)) {
            try {
              const text = await Bun.file(pkgJsonPath).text();
              const json = safeParseJson(text);
              const version = json.version || "0.0.0";
              const deps = json.dependencies ? Object.keys(json.dependencies) : [];
              resolved[pkgName] = { version, deps };
            } catch (e) {
              // Ignore
            }
          }
          // Recursively scan nested node_modules inside dependencies if they exist
          const nestedNodeModules = join(fullPath, "node_modules");
          if (existsSync(nestedNodeModules)) {
            await scan(nestedNodeModules, "");
          }
        }
      }
    }
  }

  await scan(nodeModulesPath);
  return resolved;
}

/**
 * Scan files recursively in the project to trace module imports.
 */
export async function scanImports(projectRoot: string): Promise<Record<string, string[]>> {
  const importMap: Record<string, Set<string>> = {};

  async function scan(dir: string) {
    let files: string[];
    try {
      files = await readdir(dir);
    } catch (e) {
      return;
    }

    for (const file of files) {
      const fullPath = join(dir, file);
      if (
        file === "node_modules" ||
        file === ".git" ||
        file === "dist" ||
        file === "build" ||
        file === ".next" ||
        file === "coverage" ||
        file === "out"
      ) {
        continue;
      }

      let s;
      try {
        s = await stat(fullPath);
      } catch (e) {
        continue;
      }

      if (s.isDirectory()) {
        await scan(fullPath);
      } else if (
        file.endsWith(".ts") ||
        file.endsWith(".tsx") ||
        file.endsWith(".js") ||
        file.endsWith(".jsx") ||
        file.endsWith(".mjs") ||
        file.endsWith(".cjs")
      ) {
        try {
          const content = await Bun.file(fullPath).text();
          const relPath = relative(projectRoot, fullPath);

          // Regex matching for imports and requires
          const importRegexes = [
            /import\s+.*?\s+from\s+['"]([^'"]+)['"]/g,
            /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
            /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
            /export\s+.*?\s+from\s+['"]([^'"]+)['"]/g,
          ];

          for (const regex of importRegexes) {
            let match;
            // Reset regex index
            regex.lastIndex = 0;
            while ((match = regex.exec(content)) !== null) {
              const specifier = match[1];
              if (!specifier) continue;

              // Ignore relative imports
              if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("~")) {
                continue;
              }

              // Extract package name (handling scoped packages)
              let pkgName = "";
              const parts = specifier.split("/");
              const firstPart = parts[0];
              const secondPart = parts[1];
              if (specifier.startsWith("@")) {
                if (firstPart && secondPart && parts.length >= 2) {
                  pkgName = `${firstPart}/${secondPart}`;
                } else {
                  pkgName = specifier;
                }
              } else {
                pkgName = firstPart ?? "";
              }

              if (!pkgName) continue;

              // Exclude node native modules
              if (isNativeModule(pkgName)) {
                continue;
              }

              let fileSet = importMap[pkgName];
              if (!fileSet) {
                fileSet = new Set();
                importMap[pkgName] = fileSet;
              }
              fileSet.add(relPath);
            }
          }
        } catch (e) {
          // Ignore read errors
        }
      }
    }
  }

  await scan(projectRoot);

  // Convert Sets to Arrays
  const result: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(importMap)) {
    result[key] = Array.from(value);
  }
  return result;
}

const NATIVE_MODULES = new Set([
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants",
  "crypto", "dgram", "dns", "domain", "events", "fs", "fs/promises", "http", "http2", "https",
  "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode", "querystring",
  "readline", "repl", "stream", "string_decoder", "sys", "timers", "tls", "trace_events",
  "tty", "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib", "bun", "bun:sqlite",
  "bun:jsc", "bun:ffi", "bun:test", "bun:wrap", "detection"
]);

function isNativeModule(pkgName: string): boolean {
  if (pkgName.startsWith("node:")) {
    return true;
  }
  return NATIVE_MODULES.has(pkgName);
}

/**
 * Loads project package.json and parses dependencies/lockfiles.
 */
export async function loadProject(projectRoot: string): Promise<ProjectInfo> {
  const pkgJsonPath = join(projectRoot, "package.json");
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`package.json not found in ${projectRoot}`);
  }

  const text = await Bun.file(pkgJsonPath).text();
  const pkgJson = safeParseJson(text);
  const name = pkgJson.name || relative(join(projectRoot, ".."), projectRoot) || "unnamed-project";

  // Determine package manager
  let packageManager: ProjectInfo["packageManager"] = "unknown";
  let lockData: Record<string, { version: string; deps: string[] }> = {};

  if (existsSync(join(projectRoot, "bun.lock"))) {
    packageManager = "bun";
    lockData = await parseBunLock(join(projectRoot, "bun.lock"));
  } else if (existsSync(join(projectRoot, "yarn.lock"))) {
    packageManager = "yarn";
    lockData = await parseYarnLock(join(projectRoot, "yarn.lock"));
  } else if (existsSync(join(projectRoot, "package-lock.json"))) {
    packageManager = "npm";
    lockData = await parsePackageLock(join(projectRoot, "package-lock.json"));
  } else if (existsSync(join(projectRoot, "pnpm-lock.yaml"))) {
    packageManager = "pnpm";
  }

  // Scan node_modules as backup/complement
  const nodeModulesData = await scanNodeModules(projectRoot);
  
  // Merge lockData and nodeModulesData
  const resolvedPackages: Record<string, { version: string; deps: string[] }> = {
    ...lockData,
    ...nodeModulesData,
  };

  // Scan imports
  const importMap = await scanImports(projectRoot);

  const dependencies: Record<string, DependencyInfo> = {};

  const processDirectDep = (depName: string, declaredVer: string, type: DependencyInfo["type"]) => {
    const installed = resolvedPackages[depName];
    dependencies[depName] = {
      name: depName,
      type,
      declaredVersion: declaredVer,
      installedVersion: installed?.version,
      importedBy: importMap[depName] || [],
      dependencies: installed?.deps || [],
    };
  };

  // Process Direct dependencies
  if (pkgJson.dependencies) {
    for (const [name, ver] of Object.entries<string>(pkgJson.dependencies)) {
      processDirectDep(name, ver, "prod");
    }
  }
  if (pkgJson.devDependencies) {
    for (const [name, ver] of Object.entries<string>(pkgJson.devDependencies)) {
      processDirectDep(name, ver, "dev");
    }
  }
  if (pkgJson.peerDependencies) {
    for (const [name, ver] of Object.entries<string>(pkgJson.peerDependencies)) {
      processDirectDep(name, ver, "peer");
    }
  }

  // Add Transitive dependencies (present in lock/modules but not direct)
  for (const [depName, details] of Object.entries(resolvedPackages)) {
    if (!dependencies[depName]) {
      dependencies[depName] = {
        name: depName,
        type: "transitive",
        installedVersion: details.version,
        importedBy: importMap[depName] || [],
        dependencies: details.deps || [],
      };
    }
  }

  // Double check import mapping: if package is imported but not in dependencies/resolvedPackages,
  // we still display it so the user knows they have imported an undeclared dependency!
  for (const [importedPkg, files] of Object.entries(importMap)) {
    if (!dependencies[importedPkg]) {
      dependencies[importedPkg] = {
        name: importedPkg,
        type: "transitive", // Classify as transitive/undeclared
        installedVersion: undefined,
        importedBy: files,
        dependencies: [],
      };
    }
  }

  return {
    path: projectRoot,
    name,
    packageManager,
    dependencies,
  };
}
