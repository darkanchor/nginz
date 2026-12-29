// Build once before the integration tests. Each suite owns its own processes.
import { ensureBuild } from "./harness.js";

ensureBuild();
