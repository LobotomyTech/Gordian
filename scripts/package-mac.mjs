#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const installToApplications = process.argv.includes("--install");
// Gordian is built and run on this Mac, so a development certificate is the right default; a
// Developer ID is only needed to hand the app to other machines.
const SIGNING_IDENTITY_PREFIXES = ["Apple Development:", "Developer ID Application:"];

/**
 * macOS ties the "Gordian Safe Storage" Keychain item (cookie and password encryption) to the
 * app's code signature. An ad-hoc signature changes on every build, so each rebuild made macOS
 * ask again for Keychain access. A stable team certificate keeps that grant across rebuilds.
 */
function resolveSigningIdentity() {
  if (process.env.GORDIAN_SIGN_IDENTITY) {
    return process.env.GORDIAN_SIGN_IDENTITY;
  }
  let listing = "";
  try {
    listing = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  } catch (err) {
    console.warn("[package-mac] Cannot list signing identities:", err);
    return undefined;
  }
  const names = listing.split("\n").map((line) => /"([^"]+)"/.exec(line)?.[1]).filter(Boolean);
  for (const prefix of SIGNING_IDENTITY_PREFIXES) {
    const match = names.find((name) => name.startsWith(prefix));
    if (match) {
      return match;
    }
  }
  return undefined;
}

/**
 * The packager only warns when codesign fails (for example when the Keychain prompt for the
 * signing key is dismissed) and leaves an ad-hoc app behind. Installing that would bring the
 * repeated Keychain prompts back, so a requested signature that did not take is a hard error.
 */
function assertSignedBy(appPath, identity) {
  try {
    execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "pipe" });
  } catch (err) {
    throw new Error(`Gordian.app failed signature verification after signing with ${identity}: ${err.stderr ?? err}`);
  }
  // codesign -d reports the signing authority on stderr.
  const { stderr, error } = spawnSync("codesign", ["-dv", "--verbose=2", appPath], { encoding: "utf8" });
  if (error) {
    throw new Error(`Cannot inspect the signature of Gordian.app: ${error.message}`);
  }
  if (!stderr.includes(`Authority=${identity}`)) {
    throw new Error(`Gordian.app is not signed by ${identity}; codesign probably could not use the key (check the Keychain prompt).`);
  }
}

async function main() {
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

  const signingIdentity = resolveSigningIdentity();
  if (signingIdentity) {
    console.log(`[package-mac] Signing with ${signingIdentity}`);
  } else {
    console.warn("[package-mac] No signing certificate found; the app stays ad-hoc signed and macOS will ask for Keychain access after each rebuild.");
  }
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
    ...(signingIdentity ? { osxSign: { identity: signingIdentity } } : {}),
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
  if (signingIdentity) {
    assertSignedBy(builtAppPath, signingIdentity);
  }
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
