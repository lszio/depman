import { TuiEngine } from "./tui/engine";
import { TuiDashboard } from "./tui/dashboard";

async function main() {
  const engine = new TuiEngine();
  const dashboard = new TuiDashboard(engine);

  // Start engine
  engine.start();

  // Initialize Dashboard
  await dashboard.init();
}

main().catch((err) => {
  console.error("Failed to start depman:", err);
  process.exit(1);
});
