import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveSigningIdentity, signingOptions, verifySignature } from "../scripts/mac-signing.mjs";

const development = { hash: "A".repeat(40), name: "Apple Development: Example (ABCDEFGHIJ)" };
const distribution = { hash: "B".repeat(40), name: "Developer ID Application: Example (1234567890)" };
const other = { hash: "C".repeat(40), name: "Local Signing Identity" };
const list = (...certificates) => () => certificates.map(({ hash, name }, index) =>
  `  ${index + 1}) ${hash} "${name}"`
).join("\n");

test("no Apple signing identity explicitly signs the app and nested binaries ad-hoc", () => {
  for (const listing of [list(), list(other), list({ ...other, name: "Apple Distribution: Example" })]) {
    const options = signingOptions(resolveSigningIdentity(undefined, listing));
    assert.equal(options.identity, "-");
    assert.equal(options.identityValidation, false);
    assert.equal(options.continueOnError, false);
    assert.equal(options.preAutoEntitlements, false);
    assert.equal(options.preEmbedProvisioningProfile, false);
    for (const file of ["Gordian.app", "Gordian Helper.app", "Electron Framework.framework"]) {
      assert.deepEqual(options.optionsForFile(file), { hardenedRuntime: false, timestamp: "none" });
    }
  }
});

test("an explicit dash skips Keychain discovery even on a developer Mac", () => {
  assert.equal(resolveSigningIdentity("-", () => assert.fail("unexpected identity lookup")), null);
});

test("rejects ad-hoc runtime flags even when strict codesign verification passes", {
  skip: process.platform !== "darwin"
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gordian-sign-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, "fixture");
  copyFileSync("/usr/bin/true", fixture);
  const sign = (...options) => execFileSync("codesign", [
    "--force", "--sign", "-", "--timestamp=none", ...options, fixture
  ], { stdio: "pipe" });

  sign("--options", "runtime");
  execFileSync("codesign", ["--verify", "--deep", "--strict", fixture]);
  assert.throws(() => verifySignature(fixture, null), /without Hardened Runtime/);
  sign();
  verifySignature(fixture, null);
});

test("development takes priority, with Developer ID Application as the fallback", () => {
  assert.deepEqual(resolveSigningIdentity(undefined, list(other, distribution, development)), development);
  assert.deepEqual(resolveSigningIdentity(undefined, list(other, distribution)), distribution);
  for (const cert of [development, distribution]) {
    const options = signingOptions(cert);
    assert.equal(options.identity, cert.hash);
    assert.equal(options.continueOnError, false);
    assert.equal(options.optionsForFile("Gordian.app").hardenedRuntime, true);
    assert.equal(options.optionsForFile("Gordian Helper.app").hardenedRuntime, true);
  }
});

test("explicit identities require an exact valid Apple identity name or fingerprint", () => {
  const listing = list(development, distribution, other);
  assert.deepEqual(resolveSigningIdentity(distribution.name, listing), distribution);
  assert.deepEqual(resolveSigningIdentity(distribution.hash.toLowerCase(), listing), distribution);
  for (const invalid of [other.name, other.hash, "Apple Development:", "Developer ID Application: Missing"]) {
    assert.throws(() => resolveSigningIdentity(invalid, listing), /GORDIAN_SIGN_IDENTITY/);
  }
});
