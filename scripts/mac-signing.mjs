import { execFileSync, spawnSync } from "node:child_process";

// A stable development identity preserves Keychain grants across local rebuilds.
const IDENTITY_PREFIXES = ["Apple Development:", "Developer ID Application:"];
const AD_HOC = "-";

function listIdentities() {
  try {
    return execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  } catch (error) {
    console.warn("[package-mac] Cannot list signing identities:", error.message);
    return "";
  }
}

export function resolveSigningIdentity(requested, list = listIdentities) {
  if (requested === AD_HOC) return null;

  const identities = Array.from(list().matchAll(/^\s*\d+\) ([\da-f]{40}) "([^"]+)"/gim),
    ([, hash, name]) => ({ hash: hash.toUpperCase(), name }))
    .filter(({ name }) => IDENTITY_PREFIXES.some((prefix) => name.startsWith(prefix)));

  if (requested) {
    const match = identities.find(({ name, hash }) => name === requested || hash === requested.toUpperCase());
    if (!match) {
      throw new Error("GORDIAN_SIGN_IDENTITY must match a valid Apple Development or Developer ID Application identity, or be '-' for ad-hoc signing.");
    }
    return match;
  }
  for (const prefix of IDENTITY_PREFIXES) {
    const match = identities.find(({ name }) => name.startsWith(prefix));
    if (match) return match;
  }
  return null;
}

export function signingOptions(identity) {
  if (identity) {
    return {
      identity: identity.hash,
      continueOnError: false,
      optionsForFile: () => ({ hardenedRuntime: true })
    };
  }

  // Library validation would reject Electron Framework without a shared Team ID.
  // osx-sign defaults to hardened runtime and a timestamp for each nested binary.
  return {
    identity: AD_HOC,
    identityValidation: false,
    continueOnError: false,
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    optionsForFile: () => ({ hardenedRuntime: false, timestamp: "none" })
  };
}

export function verifySignature(appPath, identity) {
  const requirements = identity ? ["-R=anchor apple generic"] : [];
  execFileSync("codesign", ["--verify", "--deep", "--strict", ...requirements, appPath]);
  const { stderr, error, status } = spawnSync("codesign", ["-dv", "--verbose=4", appPath], { encoding: "utf8" });
  if (error) throw error;
  if (status !== 0) throw new Error(`Cannot inspect ${appPath}: ${stderr}`);

  const runtime = /^CodeDirectory .*flags=.*\bruntime\b/m.test(stderr);
  if (identity) {
    if (!runtime || !/^TeamIdentifier=[A-Z0-9]{10}$/m.test(stderr) ||
        !stderr.split("\n").includes(`Authority=${identity.name}`)) {
      throw new Error(`Expected ${identity.name} with a Team ID and Hardened Runtime for ${appPath}`);
    }
  } else if (runtime || !/^Signature=adhoc$/m.test(stderr)) {
    throw new Error(`Expected an ad-hoc signature without Hardened Runtime for ${appPath}`);
  }
}
