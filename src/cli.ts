import { resolve, join } from "path";
import { existsSync } from "fs";
import { loadConfig, loadRcConfig, type DepmanConfig } from "./config";
import { loadProject, scanWorkspaces, type ProjectInfo, type DependencyInfo } from "./project";
import { syncVersion } from "./registry";

export interface CliCheckOptions {
  failOnUnused?: boolean;
  failOnUndeclared?: boolean;
  failOnMissing?: boolean;
  fail?: boolean;
  project?: string;
  cwd?: string;
}

export interface CliSyncOptions {
  src?: string;
  dest?: string;
  token?: string;
  cwd?: string;
}

// Colors for console output
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";

export async function cliCheck(options: CliCheckOptions) {
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const config = await loadConfig(cwd);
  let projectPaths: string[] = [];

  if (options.project) {
    const absPath = resolve(options.project);
    if (!existsSync(join(absPath, "package.json"))) {
      console.error(`${RED}Error: package.json not found in specified project path: ${absPath}${RESET}`);
      process.exit(1);
    }
    projectPaths = [absPath];
  } else {
    projectPaths = await scanWorkspaces([cwd]);
  }

  if (projectPaths.length === 0) {
    console.log(`${YELLOW}No projects found to check.${RESET}`);
    return;
  }

  console.log(`${BOLD}🔍 Checking dependencies for ${projectPaths.length} project(s)...${RESET}\n`);

  const failOnUnused = options.fail || options.failOnUnused;
  const failOnUndeclared = options.fail || options.failOnUndeclared;
  const failOnMissing = options.fail || options.failOnMissing;

  let overallFailed = false;

  for (const path of projectPaths) {
    try {
      const project = await loadProject(path);
      console.log(`--------------------------------------------------`);
      console.log(`${BOLD}Project: ${CYAN}${project.name}${RESET} (at ${path})`);
      console.log(`PackageManager: ${project.packageManager}`);
      console.log(`--------------------------------------------------`);

      const missing: DependencyInfo[] = [];
      const undeclared: DependencyInfo[] = [];
      const unused: DependencyInfo[] = [];

      for (const dep of Object.values(project.dependencies)) {
        // Missing
        if (dep.type !== "transitive" && dep.installedVersion === undefined) {
          missing.push(dep);
        }
        // Undeclared
        if (dep.type === "transitive" && dep.importedBy.length > 0) {
          undeclared.push(dep);
        }
        // Unused (only care about production dependencies)
        if (dep.type === "prod" && dep.importedBy.length === 0) {
          unused.push(dep);
        }
      }

      let projectHasIssues = false;

      if (missing.length > 0) {
        projectHasIssues = true;
        console.log(`  ${RED}${BOLD}✖ Missing dependencies (declared in package.json but not installed):${RESET}`);
        for (const dep of missing) {
          console.log(`     - ${dep.name} (declared: ${dep.declaredVersion || "latest"})`);
        }
        if (failOnMissing) overallFailed = true;
      }

      if (undeclared.length > 0) {
        projectHasIssues = true;
        console.log(`  ${RED}${BOLD}✖ Undeclared dependencies (imported in code but not in package.json):${RESET}`);
        for (const dep of undeclared) {
          console.log(`     - ${dep.name} (imported by: ${dep.importedBy.slice(0, 3).join(", ")}${dep.importedBy.length > 3 ? "..." : ""})`);
        }
        if (failOnUndeclared) overallFailed = true;
      }

      if (unused.length > 0) {
        projectHasIssues = true;
        console.log(`  ${YELLOW}${BOLD}⚠ Unused production dependencies (declared but not imported):${RESET}`);
        for (const dep of unused) {
          console.log(`     - ${dep.name} (declared: ${dep.declaredVersion})`);
        }
        if (failOnUnused) overallFailed = true;
      }

      if (!projectHasIssues) {
        console.log(`  ${GREEN}✅ No dependency issues found.${RESET}`);
      }
      console.log("");
    } catch (e: any) {
      console.error(`${RED}Error checking project at ${path}: ${e.message}${RESET}\n`);
      overallFailed = true;
    }
  }

  if (overallFailed) {
    console.log(`${RED}${BOLD}❌ Check failed due to dependency issues.${RESET}`);
    process.exit(1);
  } else {
    console.log(`${GREEN}${BOLD}✅ Check completed successfully. No failing issues detected.${RESET}`);
    process.exit(0);
  }
}

export async function cliList(options: { cwd?: string } = {}) {
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const config = await loadConfig(cwd);
  const projectPaths = await scanWorkspaces([cwd]);

  if (projectPaths.length === 0) {
    console.log(`${YELLOW}No projects found.${RESET}`);
    return;
  }

  console.log(`${BOLD}📋 Detected ${projectPaths.length} project(s):${RESET}\n`);

  for (const path of projectPaths) {
    try {
      const project = await loadProject(path);
      console.log(`${BOLD}Project:${RESET} ${CYAN}${project.name}${RESET}`);
      console.log(`${BOLD}Path:${RESET} ${path}`);
      console.log(`${BOLD}Package Manager:${RESET} ${project.packageManager}`);
      
      const prodDeps = Object.values(project.dependencies).filter(d => d.type === "prod");
      const devDeps = Object.values(project.dependencies).filter(d => d.type === "dev");
      const peerDeps = Object.values(project.dependencies).filter(d => d.type === "peer");

      console.log(`${BOLD}Dependencies (${prodDeps.length}):${RESET}`);
      if (prodDeps.length > 0) {
        console.log(`  ` + prodDeps.map(d => `${d.name}@${d.installedVersion || d.declaredVersion || "unknown"}`).join(", "));
      } else {
        console.log(`  (none)`);
      }

      if (devDeps.length > 0) {
        console.log(`${BOLD}DevDependencies (${devDeps.length}):${RESET}`);
        console.log(`  ` + devDeps.map(d => `${d.name}@${d.installedVersion || d.declaredVersion || "unknown"}`).join(", "));
      }

      if (peerDeps.length > 0) {
        console.log(`${BOLD}PeerDependencies (${peerDeps.length}):${RESET}`);
        console.log(`  ` + peerDeps.map(d => `${d.name}@${d.installedVersion || d.declaredVersion || "unknown"}`).join(", "));
      }
      console.log("\n" + "=".repeat(60) + "\n");
    } catch (e: any) {
      console.error(`${RED}Error loading project at ${path}: ${e.message}${RESET}\n`);
    }
  }
}

export async function cliSync(packageName: string, version: string, options: CliSyncOptions) {
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const config = await loadConfig(cwd);
  const rcConfig = await loadRcConfig(cwd);

  const srcRegistry = options.src || "https://registry.npmjs.org";
  
  // Resolve destination registry
  let destRegistry = options.dest;
  if (!destRegistry) {
    // Check local .npmrc
    if (rcConfig.registry) {
      destRegistry = rcConfig.registry;
    } else {
      // Find local registry configuration in global config (first non-npmjs registry)
      const localRegConfig = config.registries.find(r => !r.url.includes("registry.npmjs.org")) || config.registries[0];
      if (localRegConfig) {
        destRegistry = localRegConfig.url;
      }
    }
  }

  if (!destRegistry) {
    console.error(`${RED}Error: Destination registry is required. Specify it with --dest <url> or in .npmrc.${RESET}`);
    process.exit(1);
  }

  // Resolve auth token for destination registry
  let destToken = options.token;
  if (!destToken) {
    // Check .npmrc/yarnrc
    destToken = rcConfig.tokens[destRegistry] || rcConfig.tokens[destRegistry.replace(/\/$/, "")];
    if (!destToken) {
      // Check global config registries
      const matchedReg = config.registries.find(r => r.url.replace(/\/$/, "") === destRegistry!.replace(/\/$/, ""));
      if (matchedReg) {
        destToken = matchedReg.token;
      }
    }
  }

  console.log(`${BOLD}Syncing package:${RESET} ${CYAN}${packageName}@${version}${RESET}`);
  console.log(`${BOLD}Source Registry:${RESET} ${srcRegistry}`);
  console.log(`${BOLD}Destination Registry:${RESET} ${destRegistry}`);
  if (!destToken) {
    console.log(`${YELLOW}Warning: No auth token found for destination registry. Attempting anonymous sync.${RESET}`);
  }

  try {
    await syncVersion(
      srcRegistry,
      destRegistry,
      destToken || "",
      packageName,
      version,
      (msg) => console.log(`  [Sync] ${msg}`)
    );
    console.log(`\n${GREEN}${BOLD}✅ Successfully synced ${packageName}@${version} to ${destRegistry}!${RESET}`);
  } catch (e: any) {
    console.error(`\n${RED}${BOLD}❌ Sync failed: ${e.message}${RESET}`);
    process.exit(1);
  }
}
