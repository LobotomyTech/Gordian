import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";

const ERROR_LOG_DIR = "logs";
const ERROR_LOG_FILE = "main-process-errors.log";

/**
 * Electron answers an uncaught main-process error with a modal message box ("A JavaScript error
 * occurred in the main process"). Nobody may be in front of the screen to close it, and it blocks
 * the app's event loop, so errors are logged to stderr and a file instead and the app keeps
 * serving its other tabs. Registering any `uncaughtException` listener is what suppresses the box.
 */
export function installMainProcessErrorGuards(stateDir: string): void {
  const logPath = path.join(stateDir, ERROR_LOG_DIR, ERROR_LOG_FILE);
  const report = (kind: string, error: unknown): void => {
    const text = `${new Date().toISOString()} ${kind}: ${inspect(error, { depth: 4 })}\n`;
    process.stderr.write(`[gordian] ${text}`);
    try {
      mkdirSync(path.dirname(logPath), { recursive: true });
      appendFileSync(logPath, text, "utf8");
    } catch (writeError) {
      process.stderr.write(`[gordian] Cannot write ${logPath}: ${inspect(writeError)}\n`);
    }
  };
  process.on("uncaughtException", (error) => report("uncaughtException", error));
  // Node turns an unhandled rejection into an uncaught exception by default; log it as itself.
  process.on("unhandledRejection", (reason) => report("unhandledRejection", reason));
}
