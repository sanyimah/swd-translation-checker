// Smoke-test the packed npm lifecycle and file watcher without external services.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const cwd = mkdtempSync(path.join(tmpdir(), "swd-start-"));
const file = name => path.join(cwd, name);
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const archive = path.resolve("sanyimah-swd-translation-checker-" + version + ".tgz");
const env = { ...process.env };
for (const key of ["TRANSLATIONS_API_TOKEN", "TRANSLATIONS_API_URL", "TRANSLATIONS_DB_CONNECTION_STRING", "ConnectionStrings__Translations", "I18N_APP_ID"]) delete env[key];
function npm(args) {
  const win = process.platform === "win32";
  const result = spawnSync(win ? "cmd.exe" : "npm", win ? ["/d", "/c", "npm.cmd", ...args] : args,
    { cwd, env, windowsHide:true, encoding:"utf8", timeout:240000 });
  if (result.error) throw result.error;
  console.log(result.stdout, result.stderr);
  assert.equal(result.status, 0);
}
try {
  mkdirSync(file("app"));
  writeFileSync(file("app/page.tsx"), 'export const Page = () => <h1>{t("Orders")}</h1>;');
  writeFileSync(file("package.json"), JSON.stringify({name:"smoke", version:"1.0.0", private:true, scripts:{start:"node launch.cjs", build:"node -e \"console.log('built')\""}}));
  writeFileSync(file(".env.local"), "TRANSLATIONS_API_TOKEN=sample-only\n");
  env.ConnectionStrings__Translations = "Server=localhost;Database=Fake;User Id=fake;Password=fake";
  npm(["install", archive, "--prefer-offline", "--no-audit", "--no-fund"]);
  const scripts = JSON.parse(readFileSync(file("package.json"),"utf8")).scripts;
  assert.equal(scripts.prestart, "node prepare-translations.mjs");
  assert.equal(scripts.start, "i18n-keys dev start");
  assert.equal(scripts.prebuild, "node prepare-translations.mjs");
  writeFileSync(file("mock.cjs"), `
    const fs=require("node:fs"),sql=require("mssql");
    sql.ConnectionPool.prototype.connect=async()=>{};
    sql.ConnectionPool.prototype.close=async()=>{};
    sql.Request.prototype.query=async function(query){
      if(query.includes("SELECT TOP (2)")) return {recordset:[{appId:"smoke-test"}]};
      if(this.parameters.snapshot)fs.appendFileSync("sync.log",this.parameters.snapshot.value+"\\n");
      return {recordset:[]};
    };
    global.fetch=async()=>({status:456,ok:false,text:async()=>""});
  `);
  writeFileSync(file("launch.cjs"), `
    const fs=require("node:fs");
    if (!fs.readFileSync("sync.log","utf8").includes("Orders")) process.exit(1);
    if (fs.existsSync("edited")) process.exit(0);
    const timer = setInterval(() => {
      if (fs.readFileSync("sync.log","utf8").includes("Inventory")) process.exit(0);
    },250);
    setTimeout(()=>{
      fs.appendFileSync("app/page.tsx", '\\nexport const nav = t("Inventory");');
      fs.writeFileSync("edited","1");
    },5000);
    setTimeout(()=>process.exit(2),30000);
  `);
  env.NODE_OPTIONS = "--require=./mock.cjs";
  npm(["start"]);
  npm(["start"]);
  npm(["run","build"]);
  const rows = readFileSync(file("sync.log"), "utf8").trim().split("\n").map(row=>JSON.parse(row).map(entry=>entry.key));
  assert.deepEqual(rows,[["Orders"],["Orders","Inventory"],["Orders","Inventory"],["Orders","Inventory"]]);
  console.log("Verified startup, live update, restart and build with the installed package.");
} finally {
  rmSync(cwd,{recursive:true,force:true,maxRetries:3});
}
