#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";
import { resolveSigningIdentity, signingOptions, verifySignature } from "./mac-signing.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const installToApplications = process.argv.includes("--install");

async function main() {
  const signingIdentity = resolveSigningIdentity(process.env.GORDIAN_SIGN_IDENTITY?.trim());
  console.log("[package-mac] 1/4 Building TypeScript and Electron assets...");
  execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });

  console.log("[package-mac] 2/4 Generating Gordian.icns icon...");
  const icnsPath = path.join(repoRoot, "assets", "Gordian.icns");
  execFileSync("python3", [path.join(repoRoot, "scripts", "generate-icon.py")], {
    cwd: repoRoot,
    stdio: "inherit"
  });

  console.log("[package-mac] 3/4 Staging clean runtime payload...");
  const stageDir = path.join(os.tmpdir(), `gordian-stage-${Date.now()}`);
  await mkdir(stageDir, { recursive: true });

  const pkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
  const runtimePkg = {
    name: "gordian",
    productName: "Gordian",
    version: pkg.version,
    description: pkg.description,
    license: pkg.license,
    type: "module",
    main: "./dist/src/electron/main.js"
  };

  await writeFile(path.join(stageDir, "package.json"), JSON.stringify(runtimePkg, null, 2), "utf8");
  await cp(path.join(repoRoot, "dist", "src"), path.join(stageDir, "dist", "src"), {
    recursive: true
  });

  const outDir = path.join(repoRoot, "release");
  await rm(outDir, { recursive: true, force: true });

  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const electronPkg = JSON.parse(
    await readFile(path.join(repoRoot, "node_modules", "electron", "package.json"), "utf8")
  );

  console.log(`[package-mac] Signing with ${signingIdentity?.name ?? "ad-hoc signature (local use)"}`);
  console.log(`[package-mac] 4/4 Packaging Gordian.app (Electron ${electronPkg.version}, darwin-${arch})...`);
  const appPaths = await packager({
    dir: stageDir,
    out: outDir,
    name: "Gordian",
    platform: "darwin",
    arch,
    electronVersion: electronPkg.version,
    appBundleId: "com.lobotomytech.gordian",
    appCategoryType: "public.app-category.productivity",
    icon: existsSync(icnsPath) ? icnsPath : undefined,
    // Agents keep driving pages while the window is hidden or the screen is locked; App Nap would
    // otherwise throttle the whole app once it has no visible, focused window.
    extendInfo: { NSAppSleepDisabled: true },
    osxSign: signingOptions(signingIdentity),
    overwrite: true,
    asar: false,
    prune: false
  });

  await rm(stageDir, { recursive: true, force: true });

  const packagedDir = appPaths[0];
  if (!packagedDir) {
    throw new Error("Packager produced no output directory.");
  }
  const builtAppPath = path.join(packagedDir, "Gordian.app");
  verifySignature(builtAppPath, signingIdentity);
  console.log(`[package-mac] Built: ${builtAppPath}`);

  if (installToApplications) {
    const destApp = "/Applications/Gordian.app";
    console.log(`[package-mac] Installing to ${destApp}...`);
    await rm(destApp, { recursive: true, force: true });
    execFileSync("ditto", [builtAppPath, destApp], { stdio: "inherit" });
    console.log(`[package-mac] Installed successfully: ${destApp}`);
  }
}

main().catch((err) => {
  console.error("[package-mac] Failed:", err);
  process.exit(1);
});
