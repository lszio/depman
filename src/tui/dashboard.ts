import { TuiEngine } from "./engine";
import { loadConfig, saveConfig, loadRcConfig, type DepmanConfig, type RegistryConfig } from "../config";
import { loadProject, scanWorkspaces, type ProjectInfo, type DependencyInfo } from "../project";
import { getPackageVersions, syncVersion, fetchMetadata } from "../registry";
import { join } from "path";

export class TuiDashboard {
  private engine: TuiEngine;
  private config!: DepmanConfig;
  private rcConfig?: any;

  // State
  private projectPaths: string[] = [];
  private selectedProjectPathIndex: number = 0;
  private selectedProjectOffset: number = 0;
  private currentProject: ProjectInfo | null = null;
  private dependenciesList: (DependencyInfo & {
    depth?: number;
    path?: string;
    hasChildren?: boolean;
    isExpanded?: boolean;
  })[] = [];
  private expandedPaths: Set<string> = new Set<string>();

  private activeView: "projects" | "dashboard" | "config" = "projects";
  private focusedPanel: "dependencies" | "details" | "logs" = "dependencies";

  // Navigation
  private selectedDepIndex: number = 0;
  private selectedDepOffset: number = 0;
  private detailsScrollOffset: number = 0;

  // Registry version comparison (fetched async per package)
  private loadedPkgName: string = "";
  private officialVersions: string[] = [];
  private localVersions: string[] = [];
  private versionsLoading: boolean = false;
  private versionsError: string | null = null;

  // Logs
  private logs: string[] = [];
  private logScrollOffset: number = 0;

  // Modals & Forms
  private activeModal: "none" | "add_dep" | "sync" | "edit_registry" = "none";
  private modalInputs: string[] = [];
  private modalInputIndex: number = 0;
  private modalSelectIndex: number = 0;
  private isProcessing: boolean = false;

  // Dependency Add Form Fields
  private addDepFields = ["Package Name", "Version (latest, ^1.0.0, etc.)", "Type (prod/dev/peer)"];

  // Registry Config Fields
  private registryFields = ["Registry Name", "URL", "Auth Token (Optional)"];

  constructor(engine: TuiEngine) {
    this.engine = engine;
    this.addLog("depman started. Initializing...");
  }

  async init() {
    this.config = await loadConfig();
    this.addLog("Configuration loaded.");

    // Initial workspaces scan
    await this.scanForProjects();

    // Bind keyboard and resize listeners
    this.engine.onKey(this.handleKey);
    this.engine.onResize(this.handleResize);

    this.draw();
  }

  private addLog(msg: string) {
    const time = new Date().toLocaleTimeString();
    this.logs.push(`[${time}] ${msg}`);
    if (this.logs.length > 100) {
      this.logs.shift();
    }
    // Auto-scroll to bottom
    this.logScrollOffset = Math.max(0, this.logs.length - 5);
  }

  private async scanForProjects() {
    this.addLog("Scanning workspaces for projects...");
    this.projectPaths = await scanWorkspaces(this.config.workspaces);
    this.addLog(`Found ${this.projectPaths.length} project(s).`);
    this.selectedProjectPathIndex = 0;
    this.selectedProjectOffset = 0;
  }

  private async selectProject(path: string) {
    this.isProcessing = true;
    this.addLog(`Loading project at ${path}...`);
    this.draw();

    try {
      this.currentProject = await loadProject(path);
      this.rcConfig = await loadRcConfig(path);
      
      // Update dependencies list
      this.refreshDepsList();
      
      this.activeView = "dashboard";
      this.focusedPanel = "dependencies";
      this.selectedDepIndex = 0;
      this.selectedDepOffset = 0;
      this.detailsScrollOffset = 0;

      this.addLog(`Project '${this.currentProject.name}' loaded successfully.`);
      
      // Merge .npmrc registry into config registries if not present
      if (this.rcConfig?.registry) {
        const hasReg = this.config.registries.some(
          (r) => r.url.replace(/\/$/, "") === this.rcConfig.registry.replace(/\/$/, "")
        );
        if (!hasReg) {
          const newReg: RegistryConfig = {
            name: "local-npmrc",
            url: this.rcConfig.registry,
            token: this.rcConfig.tokens[this.rcConfig.registry] || "",
          };
          this.config.registries.push(newReg);
          await saveConfig(this.config);
          this.addLog(`Imported registry '${newReg.url}' from local .npmrc.`);
        }
      }

      // Fetch versions for the first package in the list
      await this.triggerFetchVersions();

    } catch (e: any) {
      this.addLog(`Error loading project: ${e.message}`);
    } finally {
      this.isProcessing = false;
      this.draw();
    }
  }

  private refreshDepsList() {
    if (!this.currentProject) return;

    const visibleList: any[] = [];
    const project = this.currentProject;

    // 1. Identify all direct/root dependencies
    const rootDeps = Object.values(project.dependencies).filter(
      (d) => d.type !== "transitive"
    );

    // Find all reachable package names from these root dependencies to detect orphans
    const reachable = new Set<string>();
    const visitReachable = (name: string) => {
      if (reachable.has(name)) return;
      reachable.add(name);
      const depInfo = project.dependencies[name];
      if (depInfo && depInfo.dependencies) {
        for (const child of depInfo.dependencies) {
          visitReachable(child);
        }
      }
    };
    for (const rootDep of rootDeps) {
      visitReachable(rootDep.name);
    }

    // Any dependency in project.dependencies that is transitive and NOT reachable
    // is an orphan/undeclared dependency, so it should be shown at root level.
    const orphanDeps = Object.values(project.dependencies).filter(
      (d) => d.type === "transitive" && !reachable.has(d.name)
    );

    // Combine root nodes
    const rootNodes = [...rootDeps, ...orphanDeps];

    // Sort root nodes: prod -> dev -> peer -> transitive
    const typeWeight = { prod: 1, dev: 2, peer: 3, transitive: 4 };
    rootNodes.sort((a, b) => {
      const wA = typeWeight[a.type];
      const wB = typeWeight[b.type];
      if (wA !== wB) return wA - wB;
      return a.name.localeCompare(b.name);
    });

    // 2. Helper to recursively add node and its children if expanded
    const addNode = (dep: DependencyInfo, depth: number, parentPath: string) => {
      const nodePath = parentPath ? `${parentPath} > ${dep.name}` : dep.name;
      const hasChildren = dep.dependencies && dep.dependencies.length > 0;
      const isExpanded = this.expandedPaths.has(nodePath);

      visibleList.push({
        ...dep,
        depth,
        path: nodePath,
        hasChildren,
        isExpanded,
      });

      if (hasChildren && isExpanded) {
        // Sort children alphabetically
        const sortedChildren = [...dep.dependencies].sort((a, b) => a.localeCompare(b));
        for (const childName of sortedChildren) {
          let childDep = project.dependencies[childName];
          if (!childDep) {
            childDep = {
              name: childName,
              type: "transitive",
              installedVersion: undefined,
              declaredVersion: undefined,
              importedBy: [],
              dependencies: [],
            };
          }
          addNode(childDep, depth + 1, nodePath);
        }
      }
    };

    for (const rootNode of rootNodes) {
      addNode(rootNode, 0, "");
    }

    this.dependenciesList = visibleList;
  }

  private getDetailsLines(dep: any): { text: string; fg: string; bold?: boolean }[] {
    const lines: { text: string; fg: string; bold?: boolean }[] = [];
    if (!dep) return lines;

    lines.push({ text: `Package: ${dep.name}`, fg: TuiEngine.FG_HIGHLIGHT, bold: true });
    lines.push({ text: `Type: ${dep.type.toUpperCase()}`, fg: dep.type === "prod" ? TuiEngine.FG_SUCCESS : dep.type === "dev" ? TuiEngine.FG_WARNING : TuiEngine.FG_SECONDARY });
    lines.push({ text: `Declared version: ${dep.declaredVersion || "N/A (transitive)"}`, fg: TuiEngine.FG_PRIMARY });
    lines.push({ text: `Installed version: ${dep.installedVersion || "not installed"}`, fg: dep.installedVersion ? TuiEngine.FG_PRIMARY : TuiEngine.FG_ERROR });
    lines.push({ text: "", fg: TuiEngine.FG_PRIMARY });

    // Usage scan results
    lines.push({ text: `Codebase Usage (Direct imports):`, fg: TuiEngine.FG_HIGHLIGHT, bold: true });
    if (!dep.importedBy || dep.importedBy.length === 0) {
      lines.push({ text: "  No direct import statements found in codebase.", fg: TuiEngine.FG_WARNING });
    } else {
      for (const file of dep.importedBy) {
        lines.push({ text: `  - ${file}`, fg: TuiEngine.FG_PRIMARY });
      }
    }
    lines.push({ text: "", fg: TuiEngine.FG_PRIMARY });

    // Registry Version Check & Sync status
    lines.push({ text: `Registry Versions & Sync Status:`, fg: TuiEngine.FG_HIGHLIGHT, bold: true });
    
    // Find local registry config
    const localRegConfig = this.config.registries.find(r => !r.url.includes("registry.npmjs.org")) || this.config.registries[0];
    lines.push({ text: `  Local Source: ${localRegConfig ? localRegConfig.name : "None configured"}`, fg: TuiEngine.FG_SECONDARY });
    
    if (this.versionsLoading) {
      lines.push({ text: "  Loading registry metadata...", fg: TuiEngine.FG_WARNING });
    } else if (this.versionsError) {
      lines.push({ text: `  Error fetching versions: ${this.versionsError}`, fg: TuiEngine.FG_ERROR });
    } else {
      const latestOfficial = this.officialVersions[this.officialVersions.length - 1] || "unknown";
      const latestLocal = this.localVersions[this.localVersions.length - 1] || "not published";
      
      lines.push({ text: `  - Latest Official (NPM): ${latestOfficial}`, fg: TuiEngine.FG_PRIMARY });
      lines.push({ text: `  - Latest Local Source:  ${latestLocal}`, fg: latestLocal === "not published" ? TuiEngine.FG_WARNING : TuiEngine.FG_PRIMARY });
      
      const unSyncedCount = this.getUnsyncedVersions().length;
      if (unSyncedCount > 0) {
        lines.push({ text: `  - ${unSyncedCount} official versions are missing locally!`, fg: TuiEngine.FG_WARNING });
        lines.push({ text: `    Press [S] to synchronize missing versions.`, fg: TuiEngine.FG_HIGHLIGHT });
      } else {
        lines.push({ text: `  - Local source is fully up to date.`, fg: TuiEngine.FG_SUCCESS });
      }
    }
    lines.push({ text: "", fg: TuiEngine.FG_PRIMARY });

    // Sub-dependencies (Transitive relations)
    const subDeps = dep.dependencies || [];
    lines.push({ text: `Sub-dependencies (${subDeps.length}):`, fg: TuiEngine.FG_HIGHLIGHT, bold: true });
    if (subDeps.length === 0) {
      lines.push({ text: "  No sub-dependencies.", fg: TuiEngine.FG_MUTED });
    } else {
      for (const child of subDeps) {
        const childInstalled = this.currentProject?.dependencies[child]?.installedVersion;
        const instLabel = childInstalled ? `@${childInstalled}` : " (missing)";
        lines.push({ text: `  - ${child}${instLabel}`, fg: childInstalled ? TuiEngine.FG_PRIMARY : TuiEngine.FG_ERROR });
      }
    }

    return lines;
  }

  private async triggerFetchVersions() {
    const dep = this.dependenciesList[this.selectedDepIndex];
    if (!dep) {
      this.loadedPkgName = "";
      this.officialVersions = [];
      this.localVersions = [];
      return;
    }

    const pkgName = dep.name;
    this.loadedPkgName = pkgName;
    this.versionsLoading = true;
    this.versionsError = null;
    this.officialVersions = [];
    this.localVersions = [];
    this.draw();

    // Find official and local registries
    const officialReg = "https://registry.npmjs.org";
    // Local registry is the first non-npmjs registry config or custom config
    const localRegConfig = this.config.registries.find(r => !r.url.includes("registry.npmjs.org")) || this.config.registries[0];

    try {
      const fetchOfficial = getPackageVersions(officialReg, pkgName);
      const fetchLocal = localRegConfig 
        ? getPackageVersions(localRegConfig.url, pkgName, localRegConfig.token || this.rcConfig?.tokens[localRegConfig.url])
        : Promise.resolve([]);

      const [offVers, locVers] = await Promise.all([fetchOfficial, fetchLocal]);

      // Verify that the selection hasn't changed while we were fetching
      if (this.loadedPkgName === pkgName) {
        this.officialVersions = offVers;
        this.localVersions = locVers;
        this.versionsLoading = false;
        this.draw();
      }
    } catch (e: any) {
      if (this.loadedPkgName === pkgName) {
        this.versionsError = e.message;
        this.versionsLoading = false;
        this.draw();
      }
    }
  }

  private handleResize = () => {
    this.draw();
  };

  private handleKey = async (key: string) => {
    // If running an async background process, block input (except Ctrl+C handled globally)
    if (this.isProcessing && this.activeModal === "none") return;

    if (this.activeModal !== "none") {
      await this.handleModalKey(key);
      return;
    }

    switch (this.activeView) {
      case "projects":
        await this.handleProjectsKey(key);
        break;
      case "dashboard":
        await this.handleDashboardKey(key);
        break;
      case "config":
        await this.handleConfigKey(key);
        break;
    }
  };

  private async handleProjectsKey(key: string) {
    const listHeight = this.engine.height - 7;
    switch (key) {
      case "\x1b[A": // Up
      case "k":
      case "K":
        if (this.selectedProjectPathIndex > 0) {
          this.selectedProjectPathIndex--;
          if (this.selectedProjectPathIndex < this.selectedProjectOffset) {
            this.selectedProjectOffset = this.selectedProjectPathIndex;
          }
          this.draw();
        }
        break;
      case "\x1b[B": // Down
      case "j":
      case "J":
        if (this.selectedProjectPathIndex < this.projectPaths.length - 1) {
          this.selectedProjectPathIndex++;
          if (this.selectedProjectPathIndex >= this.selectedProjectOffset + listHeight) {
            this.selectedProjectOffset = this.selectedProjectPathIndex - listHeight + 1;
          }
          this.draw();
        }
        break;
      case "g":
        this.selectedProjectPathIndex = 0;
        this.selectedProjectOffset = 0;
        this.draw();
        break;
      case "G":
        this.selectedProjectPathIndex = this.projectPaths.length - 1;
        this.selectedProjectOffset = Math.max(0, this.projectPaths.length - listHeight);
        this.draw();
        break;
      case "\x04": // Ctrl+D (half page down)
        {
          const scrollAmount = Math.max(1, Math.floor(listHeight / 2));
          this.selectedProjectPathIndex = Math.min(this.projectPaths.length - 1, this.selectedProjectPathIndex + scrollAmount);
          if (this.selectedProjectPathIndex >= this.selectedProjectOffset + listHeight) {
            this.selectedProjectOffset = Math.min(this.projectPaths.length - listHeight, this.selectedProjectOffset + scrollAmount);
          }
          this.draw();
        }
        break;
      case "\x15": // Ctrl+U (half page up)
        {
          const scrollAmount = Math.max(1, Math.floor(listHeight / 2));
          this.selectedProjectPathIndex = Math.max(0, this.selectedProjectPathIndex - scrollAmount);
          if (this.selectedProjectPathIndex < this.selectedProjectOffset) {
            this.selectedProjectOffset = Math.max(0, this.selectedProjectOffset - scrollAmount);
          }
          this.draw();
        }
        break;
      case "\r": // Enter
        const path = this.projectPaths[this.selectedProjectPathIndex];
        if (path) {
          await this.selectProject(path);
        }
        break;
      case "r":
      case "R":
        await this.scanForProjects();
        this.draw();
        break;
      case "c":
      case "C":
        this.activeView = "config";
        this.modalSelectIndex = 0;
        this.draw();
        break;
      case "q":
      case "Q":
        this.engine.stop();
        process.exit(0);
        break;
    }
  }

  private async handleDashboardKey(key: string) {
    if (this.focusedPanel === "dependencies") {
      const listHeight = this.engine.height - 11;
      switch (key) {
        case "\x1b[A": // Up
        case "k":
        case "K":
          if (this.selectedDepIndex > 0) {
            this.selectedDepIndex--;
            if (this.selectedDepIndex < this.selectedDepOffset) {
              this.selectedDepOffset = this.selectedDepIndex;
            }
            this.detailsScrollOffset = 0;
            this.draw();
            await this.triggerFetchVersions();
          }
          break;
        case "\x1b[B": // Down
        case "j":
        case "J":
          if (this.selectedDepIndex < this.dependenciesList.length - 1) {
            this.selectedDepIndex++;
            if (this.selectedDepIndex >= this.selectedDepOffset + listHeight) {
              this.selectedDepOffset = this.selectedDepIndex - listHeight + 1;
            }
            this.detailsScrollOffset = 0;
            this.draw();
            await this.triggerFetchVersions();
          }
          break;
        case "g":
          if (this.dependenciesList.length > 0) {
            this.selectedDepIndex = 0;
            this.selectedDepOffset = 0;
            this.detailsScrollOffset = 0;
            this.draw();
            await this.triggerFetchVersions();
          }
          break;
        case "G":
          if (this.dependenciesList.length > 0) {
            this.selectedDepIndex = this.dependenciesList.length - 1;
            this.selectedDepOffset = Math.max(0, this.dependenciesList.length - listHeight);
            this.detailsScrollOffset = 0;
            this.draw();
            await this.triggerFetchVersions();
          }
          break;
        case "\x04": // Ctrl+D (half page down)
          if (this.dependenciesList.length > 0) {
            const scrollAmount = Math.max(1, Math.floor(listHeight / 2));
            this.selectedDepIndex = Math.min(this.dependenciesList.length - 1, this.selectedDepIndex + scrollAmount);
            if (this.selectedDepIndex >= this.selectedDepOffset + listHeight) {
              this.selectedDepOffset = Math.min(this.dependenciesList.length - listHeight, this.selectedDepOffset + scrollAmount);
            }
            this.detailsScrollOffset = 0;
            this.draw();
            await this.triggerFetchVersions();
          }
          break;
        case "\x15": // Ctrl+U (half page up)
          if (this.dependenciesList.length > 0) {
            const scrollAmount = Math.max(1, Math.floor(listHeight / 2));
            this.selectedDepIndex = Math.max(0, this.selectedDepIndex - scrollAmount);
            if (this.selectedDepIndex < this.selectedDepOffset) {
              this.selectedDepOffset = Math.max(0, this.selectedDepOffset - scrollAmount);
            }
            this.detailsScrollOffset = 0;
            this.draw();
            await this.triggerFetchVersions();
          }
          break;
        case " ": // Space
        case "\r": // Enter
          {
            const selectedNode = this.dependenciesList[this.selectedDepIndex] as any;
            if (selectedNode && selectedNode.hasChildren) {
              if (this.expandedPaths.has(selectedNode.path)) {
                this.expandedPaths.delete(selectedNode.path);
                this.addLog(`Collapsed ${selectedNode.name}`);
              } else {
                this.expandedPaths.add(selectedNode.path);
                this.addLog(`Expanded ${selectedNode.name}`);
              }
              this.refreshDepsList();
              this.selectedDepIndex = Math.min(this.selectedDepIndex, this.dependenciesList.length - 1);
              this.draw();
            }
          }
          break;
        case "\t": // Tab
        case "l":
        case "L":
          this.focusedPanel = "details";
          this.draw();
          break;
        case "\x1b[Z": // Shift+Tab
          this.focusedPanel = "logs";
          this.draw();
          break;
        case "a":
        case "A":
          this.openAddDepModal();
          break;
        case "d":
        case "D":
          await this.deleteSelectedDependency();
          break;
        case "s":
        case "S":
          this.openSyncModal();
          break;
        case "u":
        case "U":
          this.openUpdateDepModal();
          break;
        case "h":
        case "H":
        case "\x1b": // Escape (go back to projects)
          this.activeView = "projects";
          this.draw();
          break;
      }
    } else if (this.focusedPanel === "details") {
      switch (key) {
        case "\x1b[A": // Up (Scroll details)
        case "k":
        case "K":
          if (this.detailsScrollOffset > 0) {
            this.detailsScrollOffset--;
            this.draw();
          }
          break;
        case "\x1b[B": // Down (Scroll details)
        case "j":
        case "J":
          {
            const dep = this.dependenciesList[this.selectedDepIndex];
            const lines = this.getDetailsLines(dep);
            const listHeight = this.engine.height - 10;
            const maxScroll = Math.max(0, lines.length - listHeight);
            if (this.detailsScrollOffset < maxScroll) {
              this.detailsScrollOffset++;
              this.draw();
            }
          }
          break;
        case "\t":
        case "l":
        case "L":
          this.focusedPanel = "logs";
          this.draw();
          break;
        case "\x1b[Z": // Shift+Tab
        case "h":
        case "H":
        case "\x1b":
          this.focusedPanel = "dependencies";
          this.draw();
          break;
        case "s":
        case "S":
          this.openSyncModal();
          break;
        case "u":
        case "U":
          this.openUpdateDepModal();
          break;
        case "d":
        case "D":
          await this.deleteSelectedDependency();
          break;
      }
    } else if (this.focusedPanel === "logs") {
      switch (key) {
        case "\x1b[A": // Up
        case "k":
        case "K":
          if (this.logScrollOffset > 0) {
            this.logScrollOffset--;
            this.draw();
          }
          break;
        case "\x1b[B": // Down
        case "j":
        case "J":
          {
            const maxLogScroll = Math.max(0, this.logs.length - 3);
            if (this.logScrollOffset < maxLogScroll) {
              this.logScrollOffset++;
              this.draw();
            }
          }
          break;
        case "\t":
          this.focusedPanel = "dependencies";
          this.draw();
          break;
        case "\x1b[Z": // Shift+Tab
          this.focusedPanel = "details";
          this.draw();
          break;
        case "h":
        case "H":
          this.focusedPanel = "dependencies";
          this.draw();
          break;
        case "l":
        case "L":
          this.focusedPanel = "details";
          this.draw();
          break;
        case "\x1b":
          this.focusedPanel = "dependencies";
          this.draw();
          break;
      }
    }
  }

  private async handleConfigKey(key: string) {
    switch (key) {
      case "\x1b[A": // Up
      case "k":
      case "K":
        if (this.modalSelectIndex > 0) {
          this.modalSelectIndex--;
          this.draw();
        }
        break;
      case "\x1b[B": // Down
      case "j":
      case "J":
        if (this.modalSelectIndex < this.config.registries.length + 1) { // registries + Add option
          this.modalSelectIndex++;
          this.draw();
        }
        break;
      case "g":
        this.modalSelectIndex = 0;
        this.draw();
        break;
      case "G":
        this.modalSelectIndex = this.config.registries.length;
        this.draw();
        break;
      case "\r": // Enter
        if (this.modalSelectIndex === this.config.registries.length) {
          // Add new Registry option
          this.openAddRegistryModal();
        } else {
          // Edit existing registry
          this.openEditRegistryModal(this.modalSelectIndex);
        }
        break;
      case "d":
      case "D":
        // Delete registry
        if (this.modalSelectIndex < this.config.registries.length && this.config.registries.length > 1) {
          const removed = this.config.registries.splice(this.modalSelectIndex, 1)[0];
          if (removed) {
            await saveConfig(this.config);
            this.addLog(`Removed registry '${removed.name}'.`);
            this.modalSelectIndex = 0;
            this.draw();
          }
        }
        break;
      case "\x1b": // Escape
      case "h":
      case "H":
        this.activeView = "projects";
        this.draw();
        break;
    }
  }

  private async handleModalKey(key: string) {
    if (this.activeModal === "sync") {
      // Version selection list keys
      const unSynced = this.getUnsyncedVersions();
      switch (key) {
        case "\x1b[A": // Up
        case "k":
        case "K":
          if (this.modalSelectIndex > 0) {
            this.modalSelectIndex--;
            this.draw();
          }
          break;
        case "\x1b[B": // Down
        case "j":
        case "J":
          if (this.modalSelectIndex < unSynced.length - 1) {
            this.modalSelectIndex++;
            this.draw();
          }
          break;
        case "g":
          this.modalSelectIndex = 0;
          this.draw();
          break;
        case "G":
          this.modalSelectIndex = unSynced.length - 1;
          this.draw();
          break;
        case "\r": // Enter (triggers sync)
          const versionToSync = unSynced[this.modalSelectIndex];
          if (versionToSync) {
            const currentPkg = this.loadedPkgName;
            this.activeModal = "none";
            await this.syncPackageVersion(currentPkg, versionToSync);
          }
          break;
        case "\x1b": // Escape
          this.activeModal = "none";
          this.draw();
          break;
      }
      return;
    }

    // Standard Form modal inputs
    if (key === "\r") { // Enter
      // Handle submit or move next
      if (this.activeModal === "add_dep") {
        await this.submitAddDep();
      } else if (this.activeModal === "edit_registry") {
        await this.submitRegistry();
      }
    } else if (key === "\x1b") { // Escape
      this.activeModal = "none";
      this.draw();
    } else if (key === "\t") { // Tab between fields
      const fieldCount = this.activeModal === "add_dep" ? this.addDepFields.length : this.registryFields.length;
      this.modalInputIndex = (this.modalInputIndex + 1) % fieldCount;
      this.draw();
    } else if (key === "\x1b[Z") { // Shift+Tab
      const fieldCount = this.activeModal === "add_dep" ? this.addDepFields.length : this.registryFields.length;
      this.modalInputIndex = (this.modalInputIndex - 1 + fieldCount) % fieldCount;
      this.draw();
    } else if (key === "\x7f" || key === "\x08") { // Backspace
      const inputVal = this.modalInputs[this.modalInputIndex];
      if (inputVal && inputVal.length > 0) {
        this.modalInputs[this.modalInputIndex] = inputVal.slice(0, -1);
        this.draw();
      }
    } else if (key.length === 1 && key.charCodeAt(0) >= 32) { // Printable chars
      const inputVal = this.modalInputs[this.modalInputIndex];
      if (inputVal !== undefined) {
        this.modalInputs[this.modalInputIndex] = inputVal + key;
        this.draw();
      }
    }
  }

  // --- CRUD API operations ---

  private openAddDepModal() {
    this.activeModal = "add_dep";
    this.modalInputs = ["", "", "prod"]; // Name, Version, Type
    this.modalInputIndex = 0;
    this.draw();
  }

  private openUpdateDepModal() {
    const dep = this.dependenciesList[this.selectedDepIndex];
    if (!dep) return;
    this.activeModal = "add_dep";
    this.modalInputs = [dep.name, dep.installedVersion || dep.declaredVersion || "latest", dep.type === "transitive" ? "prod" : dep.type];
    this.modalInputIndex = 1; // Start at version field
    this.draw();
  }

  private async submitAddDep() {
    const name = (this.modalInputs[0] ?? "").trim();
    let version = (this.modalInputs[1] ?? "").trim();
    const type = (this.modalInputs[2] ?? "").trim().toLowerCase() as "prod" | "dev" | "peer";

    if (!name) {
      this.addLog("Error: Package name cannot be empty.");
      this.activeModal = "none";
      this.draw();
      return;
    }

    if (!this.currentProject) {
      this.addLog("Error: No active project loaded.");
      this.activeModal = "none";
      this.draw();
      return;
    }

    this.activeModal = "none";
    this.isProcessing = true;
    this.addLog(`Installing ${name}@${version || "latest"} as ${type} dependency...`);
    this.draw();

    try {
      const pm = this.currentProject.packageManager || "npm";
      const args: string[] = [];

      // Determine arguments based on Package Manager
      if (pm === "bun") {
        args.push("add");
        if (type === "dev") args.push("-d");
        if (type === "peer") args.push("--peer");
        args.push(version ? `${name}@${version}` : name);
      } else if (pm === "yarn") {
        args.push("add");
        if (type === "dev") args.push("-D");
        if (type === "peer") args.push("-P");
        args.push(version ? `${name}@${version}` : name);
      } else if (pm === "pnpm") {
        args.push("add");
        if (type === "dev") args.push("-D");
        if (type === "peer") args.push("--save-peer");
        args.push(version ? `${name}@${version}` : name);
      } else { // npm
        args.push("install");
        if (type === "dev") args.push("--save-dev");
        if (type === "peer") args.push("--save-peer");
        args.push(version ? `${name}@${version}` : name);
      }

      const proc = Bun.spawn([pm === "unknown" ? "npm" : pm, ...args], {
        cwd: this.currentProject!.path,
        stdout: "pipe",
        stderr: "pipe",
      });

      const errText = await new Response(proc.stderr).text();
      const exitCode = await proc.exited;

      if (exitCode === 0) {
        this.addLog(`Successfully installed ${name}!`);
        // Reload project
        await this.reloadCurrentProject();
      } else {
        this.addLog(`Install failed: ${errText}`);
      }
    } catch (e: any) {
      this.addLog(`Install command error: ${e.message}`);
    } finally {
      this.isProcessing = false;
      this.draw();
    }
  }

  private async deleteSelectedDependency() {
    const dep = this.dependenciesList[this.selectedDepIndex];
    if (!dep) return;

    // Direct confirmation is skipped in simple TUI but logged
    this.isProcessing = true;
    this.addLog(`Uninstalling dependency ${dep.name}...`);
    this.draw();

    try {
      const pm = this.currentProject?.packageManager || "npm";
      const args: string[] = [];

      if (pm === "bun" || pm === "yarn" || pm === "pnpm") {
        args.push("remove", dep.name);
      } else {
        args.push("uninstall", dep.name);
      }

      const proc = Bun.spawn([pm === "unknown" ? "npm" : pm, ...args], {
        cwd: this.currentProject!.path,
        stdout: "pipe",
        stderr: "pipe",
      });

      const errText = await new Response(proc.stderr).text();
      const exitCode = await proc.exited;

      if (exitCode === 0) {
        this.addLog(`Successfully uninstalled ${dep.name}!`);
        await this.reloadCurrentProject();
      } else {
        this.addLog(`Uninstall failed: ${errText}`);
      }
    } catch (e: any) {
      this.addLog(`Uninstall command error: ${e.message}`);
    } finally {
      this.isProcessing = false;
      this.draw();
    }
  }

  private async reloadCurrentProject() {
    if (!this.currentProject) return;
    const path = this.currentProject.path;
    this.currentProject = await loadProject(path);
    this.refreshDepsList();
    this.selectedDepIndex = Math.min(this.selectedDepIndex, this.dependenciesList.length - 1);
    await this.triggerFetchVersions();
  }

  // --- Registry Sync Operations ---

  private getUnsyncedVersions(): string[] {
    const localSet = new Set(this.localVersions);
    // Return official versions that are not present in local registry
    return this.officialVersions.filter(v => !localSet.has(v)).reverse(); // reverse so newest is on top
  }

  private openSyncModal() {
    const dep = this.dependenciesList[this.selectedDepIndex];
    if (!dep) return;

    if (this.versionsLoading) {
      this.addLog("Versions are still loading. Please wait.");
      return;
    }

    const unSynced = this.getUnsyncedVersions();
    if (unSynced.length === 0) {
      this.addLog(`All versions of ${dep.name} are already synced to local registry.`);
      return;
    }

    this.activeModal = "sync";
    this.modalSelectIndex = 0;
    this.draw();
  }

  private async syncPackageVersion(packageName: string, version: string) {
    // Find local registry configuration
    const localRegConfig = this.config.registries.find(r => !r.url.includes("registry.npmjs.org")) || this.config.registries[0];
    if (!localRegConfig) {
      this.addLog("Error: No destination local registry configured.");
      return;
    }

    const destToken = localRegConfig.token || this.rcConfig?.tokens[localRegConfig.url];
    if (!destToken) {
      this.addLog(`Warning: No auth token found for local registry ${localRegConfig.url}. Attempting anonymous publish.`);
    }

    this.isProcessing = true;
    this.addLog(`Syncing ${packageName}@${version} from npm registry to local registry...`);
    this.draw();

    try {
      const srcReg = "https://registry.npmjs.org";
      await syncVersion(
        srcReg,
        localRegConfig.url,
        destToken || "",
        packageName,
        version,
        (msg) => {
          this.addLog(`[Sync] ${msg}`);
          this.draw();
        }
      );
      
      // Update local versions list
      this.localVersions.push(version);
      this.addLog(`Sync complete: ${packageName}@${version}`);
    } catch (e: any) {
      this.addLog(`Sync error: ${e.message}`);
    } finally {
      this.isProcessing = false;
      this.draw();
    }
  }

  // --- Registry configuration CRUD ---

  private openAddRegistryModal() {
    this.activeModal = "edit_registry";
    this.modalInputs = ["", "", ""];
    this.modalInputIndex = 0;
    this.modalSelectIndex = -1; // -1 means adding new
    this.draw();
  }

  private openEditRegistryModal(index: number) {
    const reg = this.config.registries[index];
    if (!reg) return;

    this.activeModal = "edit_registry";
    this.modalInputs = [reg.name, reg.url, reg.token || ""];
    this.modalInputIndex = 0;
    this.modalSelectIndex = index;
    this.draw();
  }

  private async submitRegistry() {
    const name = (this.modalInputs[0] ?? "").trim();
    const url = (this.modalInputs[1] ?? "").trim();
    const token = (this.modalInputs[2] ?? "").trim();

    if (!name || !url) {
      this.addLog("Error: Name and URL cannot be empty.");
      this.activeModal = "none";
      this.draw();
      return;
    }

    const regConfig: RegistryConfig = { name, url, token: token || undefined };

    if (this.modalSelectIndex === -1) {
      // Adding new
      this.config.registries.push(regConfig);
      this.addLog(`Added registry: ${name}`);
    } else {
      // Editing existing
      this.config.registries[this.modalSelectIndex] = regConfig;
      this.addLog(`Updated registry: ${name}`);
    }

    await saveConfig(this.config);
    this.activeModal = "none";
    this.modalSelectIndex = 0;
    this.draw();
  }

  // --- Drawing functions ---

  draw() {
    this.engine.clear();

    // Draw header
    this.drawHeader();

    // Draw main panel based on view
    switch (this.activeView) {
      case "projects":
        this.drawProjectsView();
        break;
      case "dashboard":
        this.drawDashboardView();
        break;
      case "config":
        this.drawConfigView();
        break;
    }

    // Draw bottom log panel
    this.drawLogsPanel();

    // Draw modals if active
    if (this.activeModal !== "none") {
      this.drawModal();
    }

    this.engine.render();
  }

  private drawHeader() {
    const w = this.engine.width;
    this.engine.drawBox(0, 0, w, 3, "DEPMAN : Project Dependency Manager", false, TuiEngine.FG_HIGHLIGHT, TuiEngine.BG_PANEL);
    
    // Breadcrumbs
    let pathLabel = "Workspaces";
    if (this.activeView === "dashboard" && this.currentProject) {
      pathLabel = `Project: ${this.currentProject.name} [${this.currentProject.packageManager}]`;
    } else if (this.activeView === "config") {
      pathLabel = "Configuration";
    }
    
    this.engine.writeString(2, 1, pathLabel, TuiEngine.FG_HIGHLIGHT, TuiEngine.BG_PANEL);

    const shortcuts = this.activeView === "projects"
      ? "[R]eload | [C]onfig | [Q]uit (Vim: j/k/g/G/Ctrl+d/u)"
      : this.activeView === "dashboard"
      ? "[Tab/h/l] Switch | [Space] Toggle | [A]dd | [D]el | [U]pdate | [S]ync | [Esc/h] Back"
      : "[Esc/h] Back | [D]el Registry | [Enter] Edit (Vim: j/k/g/G)";
    
    this.engine.writeString(w - shortcuts.length - 2, 1, shortcuts, TuiEngine.FG_SECONDARY, TuiEngine.BG_PANEL);
  }

  private drawProjectsView() {
    const w = this.engine.width;
    const h = this.engine.height - 8; // Adjust for header and logs

    this.engine.drawBox(0, 3, w, h, "Discovered Projects", true);

    if (this.projectPaths.length === 0) {
      this.engine.writeString(
        2, 5,
        "No package.json files found. Add directories to workspaces in Config [C].",
        TuiEngine.FG_WARNING
      );
      return;
    }

    const listHeight = h - 2;
    for (let i = 0; i < listHeight; i++) {
      const idx = this.selectedProjectOffset + i;
      if (idx >= this.projectPaths.length) break;

      const path = this.projectPaths[idx];
      const isSelected = idx === this.selectedProjectPathIndex;
      const bg = isSelected ? TuiEngine.BG_SELECTED : TuiEngine.BG_DEFAULT;
      const fg = isSelected ? TuiEngine.BOLD + TuiEngine.FG_PRIMARY : TuiEngine.FG_PRIMARY;

      // Draw cursor arrow
      const prefix = isSelected ? " > " : "   ";
      const displayLine = `${prefix}${path}`;
      
      this.engine.writeString(1, 4 + i, displayLine.padEnd(w - 2, " "), fg, bg);
    }
  }

  private drawDashboardView() {
    const w = this.engine.width;
    const h = this.engine.height - 8; // height space for logs/header

    const leftW = Math.floor(w * 0.55);
    const rightW = w - leftW;
    const viewH = h;

    // Draw panels
    this.drawDependenciesPanel(0, 3, leftW, viewH);
    this.drawDetailsPanel(leftW, 3, rightW, viewH);
  }

  private drawDependenciesPanel(x: number, y: number, w: number, h: number) {
    const isFocused = this.focusedPanel === "dependencies";
    this.engine.drawBox(x, y, w, h, "Dependencies List", isFocused);

    if (this.dependenciesList.length === 0) {
      this.engine.writeString(x + 2, y + 2, "No dependencies found.", TuiEngine.FG_SECONDARY);
      return;
    }

    // Draw Column Headers
    const headers = [
      { name: "Package Name", width: Math.floor(w * 0.4) },
      { name: "Type", width: 8 },
      { name: "Installed", width: 10 },
      { name: "Declared", width: 10 },
      { name: "Usage", width: 5 }
    ] as const;

    let headerStr = "  ";
    for (const col of headers) {
      headerStr += col.name.padEnd(col.width, " ");
    }
    this.engine.writeString(x + 1, y + 1, headerStr.substring(0, w - 2).padEnd(w - 2, " "), TuiEngine.FG_MUTED, TuiEngine.BG_PANEL);

    // Draw Rows
    const listHeight = h - 3;
    for (let i = 0; i < listHeight; i++) {
      const idx = this.selectedDepOffset + i;
      if (idx >= this.dependenciesList.length) break;

      const dep = this.dependenciesList[idx];
      if (!dep) break;
      const isSelected = idx === this.selectedDepIndex;
      const bg = isSelected ? TuiEngine.BG_SELECTED : TuiEngine.BG_DEFAULT;
      let fg = isSelected ? TuiEngine.BOLD + TuiEngine.FG_PRIMARY : TuiEngine.FG_PRIMARY;

      // Color coding package types
      let typeLabel = dep.type;
      let typeFg = TuiEngine.FG_MUTED;
      if (dep.type === "prod") typeFg = TuiEngine.FG_SUCCESS;
      else if (dep.type === "dev") typeFg = TuiEngine.FG_WARNING;
      else if (dep.type === "peer") typeFg = TuiEngine.FG_MUTED;

      const cursor = isSelected ? "> " : "  ";
      
      // Construct row items formatted to fit column widths
      let displayName = dep.name;
      if (dep.depth !== undefined) {
        let prefix = "  ".repeat(dep.depth);
        if (dep.hasChildren) {
          prefix += dep.isExpanded ? "▼ " : "▶ ";
        } else {
          prefix += "• ";
        }
        displayName = prefix + dep.name;
      }
      const namePart = displayName.padEnd(headers[0].width, " ");
      const typePart = typeLabel.padEnd(headers[1].width, " ");
      const instPart = (dep.installedVersion || "missing").padEnd(headers[2].width, " ");
      const declPart = (dep.declaredVersion || "lockfile").padEnd(headers[3].width, " ");
      const usagePart = `${dep.importedBy.length}`.padEnd(headers[4].width, " ");

      const rowText = `${cursor}${namePart}${typePart}${instPart}${declPart}${usagePart}`;
      
      // Render
      this.engine.writeString(x + 1, y + 2 + i, rowText.substring(0, w - 2).padEnd(w - 2, " "), fg, bg);
      
      // Override colors for non-selected row columns to make it look premium
      if (!isSelected) {
        // Overlay color to type
        const typeStartIdx = x + 3 + headers[0].width;
        this.engine.writeString(typeStartIdx, y + 2 + i, typePart, typeFg, bg);

        // Highlight missing installed versions
        if (!dep.installedVersion) {
          const instStartIdx = typeStartIdx + headers[1].width;
          this.engine.writeString(instStartIdx, y + 2 + i, "missing".padEnd(headers[2].width, " "), TuiEngine.FG_ERROR, bg);
        }

        // Highlight unused packages (0 usage) for direct production/dev dependencies
        if (dep.importedBy.length === 0 && (dep.type === "prod" || dep.type === "dev")) {
          const usageStartIdx = typeStartIdx + headers[1].width + headers[2].width + headers[3].width;
          this.engine.writeString(usageStartIdx, y + 2 + i, "0".padEnd(headers[4].width, " "), TuiEngine.FG_WARNING, bg);
        }
      }
    }
  }

  private drawDetailsPanel(x: number, y: number, w: number, h: number) {
    const isFocused = this.focusedPanel === "details";
    this.engine.drawBox(x, y, w, h, "Dependency Details", isFocused);

    const dep = this.dependenciesList[this.selectedDepIndex];
    if (!dep) {
      this.engine.writeString(x + 2, y + 2, "Select a package to view details.", TuiEngine.FG_SECONDARY);
      return;
    }

    const lines = this.getDetailsLines(dep);

    // Render lines with scrolling
    const listHeight = h - 2;
    for (let i = 0; i < listHeight; i++) {
      const idx = this.detailsScrollOffset + i;
      if (idx >= lines.length) break;

      const line = lines[idx];
      if (!line) continue;
      const fontModifier = line.bold ? TuiEngine.BOLD : "";
      
      this.engine.writeString(x + 2, y + 1 + i, line.text.substring(0, w - 4), fontModifier + line.fg);
    }
  }

  private drawConfigView() {
    const w = this.engine.width;
    const h = this.engine.height - 8;

    this.engine.drawBox(0, 3, w, h, "Settings & Registries", true);

    const leftColW = Math.floor(w * 0.45);
    
    // Draw Workspaces
    this.engine.writeString(2, 5, "Configured Workspaces:", TuiEngine.BOLD + TuiEngine.FG_HIGHLIGHT);
    for (let i = 0; i < this.config.workspaces.length; i++) {
      const ws = this.config.workspaces[i];
      if (ws) {
        this.engine.writeString(4, 6 + i, `- ${ws}`, TuiEngine.FG_PRIMARY);
      }
    }

    // Draw Registries List on right
    const regX = leftColW + 2;
    this.engine.writeString(regX, 5, "Package Registries:", TuiEngine.BOLD + TuiEngine.FG_HIGHLIGHT);

    const regCount = this.config.registries.length;
    for (let i = 0; i < regCount; i++) {
      const reg = this.config.registries[i];
      if (!reg) continue;
      const isSelected = i === this.modalSelectIndex;
      const bg = isSelected ? TuiEngine.BG_SELECTED : TuiEngine.BG_DEFAULT;
      const cursor = isSelected ? "> " : "  ";
      const display = `${cursor}${reg.name} (${reg.url})`;
      
      this.engine.writeString(regX, 7 + i * 2, display.padEnd(w - regX - 2, " "), TuiEngine.FG_PRIMARY, bg);
      
      const tokenMask = reg.token ? "********" : "none";
      this.engine.writeString(regX + 2, 8 + i * 2, `  Token: ${tokenMask}`, TuiEngine.FG_SECONDARY, bg);
    }

    // Add Registry Button
    const isAddSelected = this.modalSelectIndex === regCount;
    const bgAdd = isAddSelected ? TuiEngine.BG_SELECTED : TuiEngine.BG_DEFAULT;
    const cursorAdd = isAddSelected ? "> " : "  ";
    this.engine.writeString(regX, 7 + regCount * 2, `${cursorAdd}[Add New Registry]`.padEnd(w - regX - 2, " "), TuiEngine.FG_SUCCESS, bgAdd);
  }

  private drawLogsPanel() {
    const w = this.engine.width;
    const isFocused = this.focusedPanel === "logs";
    this.engine.drawBox(0, this.engine.height - 5, w, 5, "Log Console", isFocused, TuiEngine.FG_MUTED);

    const logCount = 3;
    for (let i = 0; i < logCount; i++) {
      const idx = this.logScrollOffset + i;
      if (idx >= this.logs.length) break;

      const log = this.logs[idx];
      if (!log) continue;
      let fg = TuiEngine.FG_PRIMARY;
      if (log.includes("[Sync]")) fg = TuiEngine.FG_HIGHLIGHT;
      if (log.includes("Error:") || log.includes("failed:")) fg = TuiEngine.FG_ERROR;
      if (log.includes("Successfully") || log.includes("complete:")) fg = TuiEngine.FG_SUCCESS;

      this.engine.writeString(2, this.engine.height - 4 + i, log.substring(0, w - 4), fg);
    }
  }

  private drawModal() {
    const w = this.engine.width;
    const h = this.engine.height;

    // Fixed size modal in the center of the screen
    const modalW = Math.max(50, Math.floor(w * 0.5));
    
    if (this.activeModal === "sync") {
      const unSynced = this.getUnsyncedVersions();
      const modalH = Math.min(15, unSynced.length + 4);
      const modalX = Math.floor((w - modalW) / 2);
      const modalY = Math.floor((h - modalH) / 2);

      this.engine.drawBox(modalX, modalY, modalW, modalH, "Sync Version to Local Source", true, TuiEngine.FG_HIGHLIGHT, TuiEngine.BG_PANEL);
      this.engine.writeString(modalX + 2, modalY + 1, "Select version to sync (NPM -> Local):", TuiEngine.FG_SECONDARY, TuiEngine.BG_PANEL);

      for (let i = 0; i < modalH - 3; i++) {
        const idx = i; // simple scroll not needed if list is small, or we can add it
        if (idx >= unSynced.length) break;

        const ver = unSynced[idx];
        if (!ver) continue;
        const isSelected = idx === this.modalSelectIndex;
        const bg = isSelected ? TuiEngine.BG_SELECTED : TuiEngine.BG_PANEL;
        const cursor = isSelected ? " > " : "   ";
        
        this.engine.writeString(modalX + 1, modalY + 2 + i, `${cursor}${ver}`.padEnd(modalW - 2, " "), TuiEngine.FG_PRIMARY, bg);
      }
      return;
    }

    // Input fields modals
    const fields = this.activeModal === "add_dep" ? this.addDepFields : this.registryFields;
    const modalH = fields.length * 3 + 4;
    
    const modalX = Math.floor((w - modalW) / 2);
    const modalY = Math.floor((h - modalH) / 2);

    const title = this.activeModal === "add_dep" ? "Manage Dependency" : "Registry Connection Configuration";
    this.engine.drawBox(modalX, modalY, modalW, modalH, title, true, TuiEngine.FG_HIGHLIGHT, TuiEngine.BG_PANEL);

    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      if (!field) continue;
      const value = this.modalInputs[i] || "";
      const isFocusedField = i === this.modalInputIndex;
      
      const fieldY = modalY + 2 + i * 3;
      this.engine.writeString(modalX + 2, fieldY, field, TuiEngine.FG_SECONDARY, TuiEngine.BG_PANEL);
      
      const inputBg = isFocusedField ? TuiEngine.BG_DEFAULT : TuiEngine.BG_PANEL;
      const inputBorderFg = isFocusedField ? TuiEngine.FG_HIGHLIGHT : TuiEngine.FG_MUTED;
      
      // Draw input box
      this.engine.drawBox(modalX + 2, fieldY + 1, modalW - 4, 1, undefined, isFocusedField, inputBorderFg, inputBg);
      this.engine.writeString(modalX + 3, fieldY + 1, value.substring(0, modalW - 6), TuiEngine.FG_PRIMARY, inputBg);
      
      // Draw active cursor block in input
      if (isFocusedField) {
        const cursorX = modalX + 3 + value.length;
        if (cursorX < modalX + modalW - 3) {
          this.engine.writeCell(cursorX, fieldY + 1, " ", TuiEngine.FG_PRIMARY, TuiEngine.BG_SELECTED);
        }
      }
    }

    this.engine.writeString(modalX + 2, modalY + modalH - 2, "[Tab] Move Field | [Enter] Submit | [Esc] Cancel", TuiEngine.FG_SECONDARY, TuiEngine.BG_PANEL);
  }
}
