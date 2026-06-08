import { homedir } from "os";
import { join } from "path";
import { existsSync, mkdirSync } from "fs";
import { dirname } from "path";

export interface RegistryConfig {
  name: string;
  url: string;
  token?: string;
}

export interface DepmanConfig {
  registries: RegistryConfig[];
}

const GLOBAL_CONFIG_FILE = join(homedir(), "config", "depman", "config.json");

const DEFAULT_CONFIG: DepmanConfig = {
  registries: [
    {
      name: "npm",
      url: "https://registry.npmjs.org",
    },
  ],
};

/**
 * Loads the depman configuration by merging global configuration
 * (~/config/depman/config.json) and local configuration (.depman.json).
 */
export async function loadConfig(cwd: string = process.cwd()): Promise<DepmanConfig> {
  const localConfigFile = join(cwd, ".depman.json");
  
  let globalConfig: DepmanConfig = { registries: [] };
  let hasGlobal = false;

  // 1. Load global config
  try {
    if (existsSync(GLOBAL_CONFIG_FILE)) {
      const file = Bun.file(GLOBAL_CONFIG_FILE);
      const data = await file.json();
      globalConfig = {
        registries: data.registries || [],
      };
      hasGlobal = true;
    }
  } catch (e) {
    // Ignore parsing errors, fallback to empty
  }

  if (!hasGlobal && !existsSync(localConfigFile)) {
    // Write default config globally if no config exists anywhere
    globalConfig = DEFAULT_CONFIG;
    await saveConfig(globalConfig, cwd, "global");
  }

  // 2. Load local config
  let localConfig: DepmanConfig = { registries: [] };
  try {
    if (existsSync(localConfigFile)) {
      const file = Bun.file(localConfigFile);
      const data = await file.json();
      localConfig = {
        registries: data.registries || [],
      };
    }
  } catch (e) {
    // Ignore parsing errors, fallback to empty
  }

  // 3. Merge configurations
  const mergedRegistriesMap = new Map<string, RegistryConfig>();
  
  for (const reg of globalConfig.registries) {
    mergedRegistriesMap.set(reg.url.replace(/\/$/, ""), reg);
  }
  for (const reg of localConfig.registries) {
    mergedRegistriesMap.set(reg.url.replace(/\/$/, ""), reg);
  }

  // If both configurations were empty, fallback to default registries
  const mergedRegistries = Array.from(mergedRegistriesMap.values());
  return {
    registries: mergedRegistries.length > 0 ? mergedRegistries : DEFAULT_CONFIG.registries,
  };
}

/**
 * Saves configuration to the appropriate file.
 */
export async function saveConfig(
  config: DepmanConfig,
  cwd: string = process.cwd(),
  scope?: "global" | "local"
): Promise<void> {
  const localConfigFile = join(cwd, ".depman.json");
  
  let targetFile = GLOBAL_CONFIG_FILE;
  if (scope === "local") {
    targetFile = localConfigFile;
  } else if (scope === "global") {
    targetFile = GLOBAL_CONFIG_FILE;
  } else {
    // Auto-detect: if local config exists, save to local config, otherwise global
    if (existsSync(localConfigFile)) {
      targetFile = localConfigFile;
    }
  }

  // Ensure target directory exists
  const dir = dirname(targetFile);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const file = Bun.file(targetFile);
  await Bun.write(file, JSON.stringify(config, null, 2));
}

/**
 * Parsed .npmrc / .yarnrc configuration.
 */
export interface RcConfig {
  registry?: string;
  tokens: Record<string, string>; // Maps registry URLs to tokens
}

/**
 * Reads local and user-level .npmrc files to extract registry settings and auth tokens.
 */
export async function loadRcConfig(projectRoot: string): Promise<RcConfig> {
  const rcConfig: RcConfig = {
    tokens: {},
  };

  const npmrcPaths = [
    join(homedir(), ".npmrc"),
    join(projectRoot, ".npmrc"),
  ];

  for (const path of npmrcPaths) {
    if (existsSync(path)) {
      try {
        const text = await Bun.file(path).text();
        const lines = text.split(/\r?\n/);
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
            continue;
          }

          const eqIdx = trimmed.indexOf("=");
          if (eqIdx === -1) continue;

          const key = trimmed.substring(0, eqIdx).trim();
          const value = trimmed.substring(eqIdx + 1).trim();

          if (key === "registry") {
            rcConfig.registry = value;
          } else if (key.includes(":_authToken")) {
            // Format: //registry.npmjs.org/:_authToken=npm_xyz
            // Or: registry.npmjs.org/:_authToken=npm_xyz
            const parts = key.split(":_authToken");
            let regUrl = parts[0] ?? "";
            // Normalize registry URL
            if (!regUrl.startsWith("http://") && !regUrl.startsWith("https://")) {
              if (regUrl.startsWith("//")) {
                regUrl = "https:" + regUrl;
              } else {
                regUrl = "https://" + regUrl;
              }
            }
            // Ensure trailing slash
            if (!regUrl.endsWith("/")) {
              regUrl += "/";
            }
            rcConfig.tokens[regUrl] = value;
          } else if (key.includes(":_auth")) {
            // Alternate token/auth encoding (sometimes base64 user:pass)
            const parts = key.split(":_auth");
            let regUrl = parts[0] ?? "";
            if (!regUrl.startsWith("http://") && !regUrl.startsWith("https://")) {
              if (regUrl.startsWith("//")) {
                regUrl = "https:" + regUrl;
              } else {
                regUrl = "https://" + regUrl;
              }
            }
            if (!regUrl.endsWith("/")) {
              regUrl += "/";
            }
            rcConfig.tokens[regUrl] = value;
          }
        }
      } catch (e) {
        // Ignore parsing errors for individual files
      }
    }
  }

  // Also try to check .yarnrc.yml (Yarn Berry)
  const yarnrcPath = join(projectRoot, ".yarnrc.yml");
  if (existsSync(yarnrcPath)) {
    try {
      const text = await Bun.file(yarnrcPath).text();
      // Simple yaml parsing using lines
      const lines = text.split(/\r?\n/);
      let inNpmRegistries = false;
      let currentRegistry = "";
      
      for (const line of lines) {
        const indent = line.search(/\S/);
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;

        if (trimmed.startsWith("npmRegistryServer:")) {
          const parts = trimmed.split("npmRegistryServer:");
          const rawVal = parts[1];
          if (rawVal) {
            const val = rawVal.trim().replace(/['"]/g, "");
            rcConfig.registry = val;
          }
        }

        // Parse token structure in yarnrc.yml:
        // npmRegistries:
        //   "https://registry.yarnpkg.com":
        //     npmAuthToken: "xyz"
        if (trimmed.startsWith("npmRegistries:")) {
          inNpmRegistries = true;
          continue;
        }

        if (inNpmRegistries) {
          if (indent === 0 && !trimmed.startsWith("npmRegistries:")) {
            inNpmRegistries = false;
          } else if (indent === 2 && trimmed.endsWith(":")) {
            currentRegistry = trimmed.slice(0, -1).trim().replace(/['"]/g, "");
            if (!currentRegistry.endsWith("/")) currentRegistry += "/";
          } else if (indent === 4 && trimmed.startsWith("npmAuthToken:")) {
            const parts = trimmed.split("npmAuthToken:");
            const rawToken = parts[1];
            if (rawToken) {
              const token = rawToken.trim().replace(/['"]/g, "");
              if (currentRegistry) {
                rcConfig.tokens[currentRegistry] = token;
              }
            }
          }
        }
      }

    } catch (e) {
      // Ignore
    }
  }

  return rcConfig;
}
