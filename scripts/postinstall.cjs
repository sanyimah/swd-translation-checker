const path = require("node:path");

const appDirectory = process.env.INIT_CWD;

if (
  appDirectory &&
  path.resolve(appDirectory) === path.resolve(__dirname, "..")
) {
  console.log(
    "[swd-translation-checker] Skipping automatic setup in the package source checkout.",
  );
  process.exit(0);
}

import("../dist/postinstall.js").catch((error) => {
  console.error(
    `[swd-translation-checker] Automatic setup failed: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exitCode = 1;
});
