import { existsSync } from "node:fs";
import path from "node:path";
import { initializeProject } from "./initializer.js";

const appDirectory = process.env.INIT_CWD;

if (!appDirectory || !existsSync(path.join(appDirectory, "package.json"))) {
  console.warn(
    "[swd-translation-checker] Automatic setup skipped: npm did not provide a client app folder. Run `npx i18n-keys init` from the client app folder.",
  );
} else {
    const result = initializeProject(appDirectory);
    console.log(
      `[swd-translation-checker] Automatic setup completed for ${result.entrypoint || "source sync (no runtime entrypoint detected)"}.`,
    );
    if (result.hooksAdded.length) {
      console.log(
        `[swd-translation-checker] Added translation preparation hooks: ${result.hooksAdded.join(", ")}.`,
      );
    } else if (result.hooksReady) {
      console.log(
        "[swd-translation-checker] Translation preparation is already included in your app scripts.",
      );
    } else {
      console.warn(
        "[swd-translation-checker] No supported app script was found. Run `npx i18n-keys prepare` before your app command.",
      );
    }
    if (result.devWatchEnabled) {
      console.log(
        "[swd-translation-checker] Live translation watching enabled.",
      );
    }
}
