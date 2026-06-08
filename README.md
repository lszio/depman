# depman

[![CI Status](https://github.com/lszio/depman/actions/workflows/ci.yml/badge.svg)](https://github.com/lszio/depman/actions/workflows/ci.yml)
[![Bun Runtime](https://img.shields.io/badge/Runtime-Bun-black?style=flat&logo=bun)](https://bun.sh)

`depman` is a fast, lightweight dependency manager and visualizer for monorepos, multi-project workspaces, and standalone Node.js/Bun projects. It features an interactive terminal user interface (TUI), a CI-friendly CLI, and a programmatic TypeScript SDK.

---

## ✨ Features

- 🖥️ **Interactive TUI Dashboard**: Visual representation of project structures, package types, version statuses, and registry states.
- 🔍 **Import Analysis**: Scans source files to identify **unused** declared dependencies and **undeclared** imported dependencies (direct import tracing).
- 🔄 **Registry Synchronization**: Download tarballs from official registries (e.g., NPM) and publish them to local/private package registries directly inside the TUI or via the CLI.
- ⚙️ **CI/CD Command Line**: Run non-interactive dependency health checks with configurable exit codes (e.g., fail on missing/undeclared dependencies).
- 🧩 **Smart Configuration**: Automatic detection of project package managers (`npm`, `yarn`, `bun`, `pnpm`), and credentials/tokens parsing from `.npmrc` and `.yarnrc.yml`.
- 🧰 **Developer SDK**: Built-in TypeScript declarations to load project info and control registries programmatically.

---

## 🚀 Installation & Build

### Install Dependencies
`depman` is built on top of [Bun](https://bun.sh). To install dependencies, run:
```bash
bun install
```

### Run Locally
```bash
bun start             # Launch interactive TUI
bun index.ts check    # Run CLI dependency checks
```

### Build Distribution Packages
Build the SDK, bundled CLI, and standalone native compiled binaries for Linux, macOS, and Windows:
```bash
bun run build
```
The compiled assets will be placed in the `dist/` directory:
- `dist/sdk/`: TypeScript SDK with `.d.ts` definitions.
- `dist/cli/`: Executable JS bundle for local execution.
- `dist/bin/`: Standalone native binaries (`depman-linux-x64`, `depman-macos-arm64`, etc.).

---

## ⌨️ Interactive TUI Navigation & Vim Bindings

To launch the TUI dashboard, run `bun start` (or execute the compiled binary directly). The TUI is fully optimized for keyboard navigation, including standard cursor keys and comprehensive **Vim keybindings**.

| Action / Panel | Arrow / System Keys | Vim Keys | Description |
| :--- | :--- | :--- | :--- |
| **Move Up / Down** | `↑` / `↓` | `k` / `j` (or `K` / `J`) | Navigate through lists and scroll detail panels |
| **Jump to Top** | — | `g` | Go to the first item in the active list |
| **Jump to Bottom** | — | `G` | Go to the last item in the active list |
| **Half-Page Down** | `PageDown` | `Ctrl + d` | Scroll down half a page in lists |
| **Half-Page Up** | `PageUp` | `Ctrl + u` | Scroll up half a page in lists |
| **Switch Focus Left** | `Shift + Tab` | `h` (or `H`) | Move focus to the left panel, or go back to Projects list |
| **Switch Focus Right**| `Tab` | `l` (or `L`) | Move focus to the right panel |
| **Reload List** | `r` / `R` | — | Rescan workspaces in the Project list view |
| **Manage Registry** | `c` / `C` | — | Enter the Settings / Registries view |
| **Quit App** | `q` / `Q` | `Ctrl + c` | Exit depman immediately |

### Panel Flow in Dashboard
The dashboard view contains three panels: **Dependencies List** (left), **Dependency Details** (right), and **Log Console** (bottom).
- Use `l` or `Tab` to navigate panel focus from left to right: **Dependencies** ➔ **Details** ➔ **Logs** ➔ **Dependencies**.
- Use `h` to navigate panel focus in reverse: **Logs** / **Details** ➔ **Dependencies** ➔ (Goes back to projects list).
- Within **Dependency Details** or **Logs**, use `j` / `k` to scroll through the metadata contents.

---

## 💻 CLI Commands (CI/CD Friendly)

`depman` provides robust command line arguments for scripting and CI environment automation.

```bash
depman <command> [options]
```

**Global Options**:
- `--cwd <path>`: Specifies the workspace root directory to scan (defaults to the current working directory).

### 1. `depman check`
Scans and checks project dependencies for problems.

**Options**:
- `--fail-on-unused`: Exit with status code `1` if unused production dependencies are detected in `package.json`.
- `--fail-on-undeclared`: Exit with status code `1` if the code imports packages not declared in `package.json`.
- `--fail-on-missing`: Exit with status code `1` if declared dependencies are not installed in `node_modules` or `lockfile`.
- `--fail`: Shortcut that enables all three `--fail-on-*` flags.
- `--project <path>`: Runs checks on a specific project directory instead of scanning configured workspaces.

**Examples**:
```bash
# Verify workspace dependencies (exit 0 on warning)
bun index.ts check

# Strict CI check (fails if any package is undeclared or missing)
bun index.ts check --fail-on-undeclared --fail-on-missing

# Full validation check
bun index.ts check --fail
```

### 2. `depman list`
Lists all detected projects in the workspaces along with their dependencies (`dependencies`, `devDependencies`, `peerDependencies`).

```bash
bun index.ts list
```

### 3. `depman sync`
Synchronizes a package version from a source registry (e.g. NPM) to your destination/local private registry.

```bash
bun index.ts sync <package> <version> [options]
```
**Options**:
- `--src <url>`: Source registry URL (default: `https://registry.npmjs.org`).
- `--dest <url>`: Destination registry URL (defaults to your local `.npmrc` registry or `.depmanrc.json`).
- `--token <token>`: Auth token for destination registry (optional, will check `.npmrc` / `.yarnrc.yml` if omitted).

**Example**:
```bash
bun index.ts sync lodash 4.17.21 --dest http://localhost:4873 --token secret-token
```

---

## 🔌 Programmatic SDK Usage

You can import `depman`'s core engine, scanners, and registry syncing functions directly into your TypeScript scripts.

```typescript
import { loadProject, scanWorkspaces, syncVersion } from "./dist/sdk/sdk.js";

// 1. Scan workspaces
const workspacePaths = await scanWorkspaces(["./packages", "./apps"]);

// 2. Load and inspect project dependency tree
for (const path of workspacePaths) {
  const project = await loadProject(path);
  console.log(`Project Name: ${project.name} (${project.packageManager})`);
  
  // Find undeclared imports
  const undeclared = Object.values(project.dependencies).filter(
    (dep) => dep.type === "transitive" && dep.importedBy.length > 0
  );
  console.log("Undeclared dependencies:", undeclared.map(d => d.name));
}
```

## ⚙️ Configuration Files

`depman` supports both global and local configurations. 

### 1. Global Configuration (`~/config/depman/config.json`)
On startup, `depman` creates a global configuration file at `~/config/depman/config.json`. You can modify it to configure default package registries.

```json
{
  "registries": [
    {
      "name": "npm",
      "url": "https://registry.npmjs.org"
    },
    {
      "name": "verdaccio",
      "url": "http://localhost:4873",
      "token": "npm_xyz123"
    }
  ]
}
```

### 2. Local Configuration (`.depman.json`)
You can place a `.depman.json` file in the root directory of your workspace (e.g. adjacent to your package manager lockfiles). Any configuration in `.depman.json` (such as project-specific registry endpoints or tokens) will override/extend the global configuration settings.

---

## 📄 License
MIT
