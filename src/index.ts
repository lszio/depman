import { TuiEngine } from "./tui/engine";
import { TuiDashboard } from "./tui/dashboard";
import { cliCheck, cliList, cliSync } from "./cli";

function printHelp() {
  console.log(`
depman - Project Dependency Manager and Visualizer

Usage:
  depman                              Launch the interactive TUI Dashboard (default)
  depman check [options]              Scan and check dependencies for issues (CI friendly)
  depman list                         List all detected projects and their direct dependencies
  depman sync <package> <version>     Sync a package version from source registry to local registry
  depman help, -h, --help             Show this help message

Global Options:
  --cwd <path>                        Specify the workspace directory (default: current directory)

Options for 'check':
  --fail-on-unused                    Exit with non-zero code if unused dependencies are found
  --fail-on-undeclared                Exit with non-zero code if undeclared dependencies are found
  --fail-on-missing                   Exit with non-zero code if missing/uninstalled dependencies are found
  --fail                              Enable all --fail-on-* flags
  --project <path>                    Specify a single project directory path to check

Options for 'sync':
  --src <url>                         Source registry URL (default: https://registry.npmjs.org)
  --dest <url>                        Destination registry URL
  --token <token>                     Auth token for destination registry (optional)
`);
}

async function main() {
  const args = process.argv.slice(2);

  let cwd = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;

    if (arg === "--cwd") {
      if (i + 1 < args.length) {
        const nextVal = args[i + 1];
        if (nextVal !== undefined) {
          cwd = nextVal;
          args.splice(i, 2);
          i--;
        }
      }
    } else if (arg.startsWith("--cwd=")) {
      cwd = arg.substring(6);
      args.splice(i, 1);
      i--;
    }
  }

  const command = args[0];

  if (!command) {
    // Start interactive TUI
    const engine = new TuiEngine();
    const dashboard = new TuiDashboard(engine, cwd);
    engine.start();
    await dashboard.init();
    return;
  }

  if (command === "help" || command === "-h" || command === "--help") {
    printHelp();
    process.exit(0);
  }

  if (command === "check") {
    const options: any = { cwd };
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--fail-on-unused") {
        options.failOnUnused = true;
      } else if (arg === "--fail-on-undeclared") {
        options.failOnUndeclared = true;
      } else if (arg === "--fail-on-missing") {
        options.failOnMissing = true;
      } else if (arg === "--fail") {
        options.fail = true;
      } else if (arg === "--project") {
        options.project = args[++i];
      } else {
        console.error(`Unknown option: ${arg}`);
        printHelp();
        process.exit(1);
      }
    }
    await cliCheck(options);
    return;
  }

  if (command === "list") {
    await cliList({ cwd });
    return;
  }

  if (command === "sync") {
    const pkg = args[1];
    const ver = args[2];
    if (!pkg || !ver || pkg.startsWith("-") || ver.startsWith("-")) {
      console.error("Error: 'sync' requires <package> and <version> arguments.");
      printHelp();
      process.exit(1);
    }

    const options: any = { cwd };
    for (let i = 3; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--src") {
        options.src = args[++i];
      } else if (arg === "--dest") {
        options.dest = args[++i];
      } else if (arg === "--token") {
        options.token = args[++i];
      } else {
        console.error(`Unknown option: ${arg}`);
        printHelp();
        process.exit(1);
      }
    }
    await cliSync(pkg, ver, options);
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error("Failed to execute depman:", err);
  process.exit(1);
});
