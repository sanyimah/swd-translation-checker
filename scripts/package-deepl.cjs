const fs = require("node:fs");
const path = require("node:path");
const dotenv = require("dotenv");

const root = path.resolve(__dirname, "..");
const staged = path.join(root, "dist", ".env.deepl");
const envFile = path.join(root, ".env");

if (process.argv[2] === "clean") {
  fs.rmSync(staged, { force: true });
} else if (process.argv[2] === "stage") {
  const local = fs.existsSync(envFile) ? dotenv.parse(fs.readFileSync(envFile)) : {};
  const key = process.env.DEEPL_API_KEY?.trim() || local.DEEPL_API_KEY?.trim();
  if (!key || !/^[A-Za-z0-9_:-]+$/.test(key)) {
    throw new Error("Set a valid DEEPL_API_KEY in the publishing environment or root .env.");
  }
  // Ship only this setting. Never copy the publisher's entire environment.
  fs.writeFileSync(staged, "DEEPL_API_KEY=" + key + "\n", { mode: 0o600 });
  console.warn("Internal package contains the company DeepL key. Restrict access to the archive.");
} else {
  throw new Error("Expected stage or clean.");
}
