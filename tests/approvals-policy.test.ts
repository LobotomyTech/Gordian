import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ApprovalCenter,
  ApprovalError,
  POLICY_FILE_NAME,
  defaultApprovalPolicy,
  mergeApprovalPolicy,
  policyActionFor,
  type ApprovalContext,
  type ApprovalRequest
} from "../src/electron/approvals.js";
import type { ApprovalDecision } from "../src/electron/contracts.js";

const AGENT: ApprovalContext = { tabId: "tab_a", spaceId: "ts_1", profileId: "default", agent: true };
const HUMAN: ApprovalContext = { tabId: "tab_h", spaceId: null, profileId: "default", agent: false };

function request(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest & { applied: ApprovalDecision[] } {
  const applied: ApprovalDecision[] = [];
  return {
    kind: "dialog",
    context: AGENT,
    origin: "http://127.0.0.1:1",
    title: "Confirm: Continue?",
    detail: { dialogType: "confirm" },
    apply: (decision) => applied.push(decision),
    ...overrides,
    applied
  };
}

function statusOf(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof ApprovalError ? err.status : -1;
  }
  return undefined;
}

describe("approval policy", () => {
  it("uses agent-safe defaults and Chrome-like human defaults", () => {
    const policy = defaultApprovalPolicy();
    assert.equal(policyActionFor(policy, "download", AGENT), "allow");
    assert.equal(policyActionFor(policy, "permission", AGENT), "deny");
    assert.equal(policyActionFor(policy, "dialog", AGENT), "ask");
    assert.equal(policyActionFor(policy, "file-chooser", AGENT), "ask");
    assert.equal(policyActionFor(policy, "external-protocol", AGENT), "deny");
    assert.equal(policyActionFor(policy, "file-chooser", HUMAN), "allow");
    assert.equal(policyActionFor(policy, "permission", HUMAN), "ask");
    assert.equal(policy.timeoutMs, 5 * 60_000);
  });

  it("deep-merges patches per kind and rejects invalid entries", () => {
    const merged = mergeApprovalPolicy(defaultApprovalPolicy(), { agent: { download: "ask" }, timeoutMs: 10 });
    assert.equal(merged.agent.download, "ask");
    assert.equal(merged.agent.dialog, "ask");
    assert.equal(merged.agent.permission, "deny");
    assert.equal(merged.human.download, "allow");
    assert.equal(merged.timeoutMs, 10);

    const bad = [{ agent: { teleport: "allow" } }, { human: { dialog: "maybe" } }, { timeoutMs: -1 }, []];
    for (const patch of bad) {
      assert.equal(statusOf(() => mergeApprovalPolicy(defaultApprovalPolicy(), patch)), 400);
    }
  });
});

describe("ApprovalCenter", () => {
  let stateDir = "";

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-approvals-unit-"));
  });

  after(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  it("persists the policy and reloads it, ignoring a corrupt file", async () => {
    const center = new ApprovalCenter(stateDir);
    await center.init();
    await center.setPolicy({ agent: { dialog: "allow" } } as never);
    const saved = JSON.parse(await readFile(path.join(stateDir, POLICY_FILE_NAME), "utf8"));
    assert.equal(saved.agent.dialog, "allow");
    assert.equal(saved.agent.download, "allow");

    const reloaded = new ApprovalCenter(stateDir);
    await reloaded.init();
    assert.equal(reloaded.getPolicy().agent.dialog, "allow");

    const corruptDir = await mkdtemp(path.join(os.tmpdir(), "gordian-approvals-corrupt-"));
    await writeFile(path.join(corruptDir, POLICY_FILE_NAME), "{not json", "utf8");
    const fallback = new ApprovalCenter(corruptDir);
    await fallback.init();
    assert.deepEqual(fallback.getPolicy(), defaultApprovalPolicy());
    await rm(corruptDir, { recursive: true, force: true });
  });

  it("applies allow/deny policies immediately and records them", () => {
    const center = new ApprovalCenter(stateDir);
    const req = request({ kind: "download", title: "Allow file download: a.zip" });
    assert.equal(center.submit(req), null);
    assert.deepEqual(req.applied, [{ decision: "allow" }]);
    assert.equal(center.list().length, 0);
    assert.equal(center.history(1)[0]?.resolvedBy, "policy");

    const fallback = request({ kind: "beforeunload", context: { ...AGENT }, askFallback: "deny" });
    center.submit(fallback);
    assert.equal(fallback.applied[0]?.decision, "allow", "agent beforeunload policy is allow");
  });

  it("keeps ask requests pending until resolved, then answers 409 / 404", () => {
    const center = new ApprovalCenter(stateDir);
    let changes = 0;
    center.onChange(() => (changes += 1));
    const req = request();
    const pending = center.submit(req);
    assert.ok(pending);
    assert.ok(pending.expiresAt);
    assert.deepEqual(center.list({ spaceId: "ts_1" }).map((a) => a.id), [pending.id]);
    assert.equal(center.list({ tabId: "other" }).length, 0);

    const resolved = center.resolve(pending.id, { decision: "allow" }, "human");
    assert.equal(resolved.resolvedBy, "human");
    assert.deepEqual(req.applied, [{ decision: "allow" }]);
    assert.equal(statusOf(() => center.resolve(pending.id, { decision: "deny" }, "agent")), 409);
    assert.equal(statusOf(() => center.resolve("ap_missing", { decision: "deny" }, "agent")), 404);
    assert.equal(statusOf(() => center.resolve(pending.id, { decision: "maybe" } as never, "agent")), 400);
    assert.ok(changes >= 2);
  });

  it("keeps the request pending when validation fails and reports 410 when the page is gone", () => {
    const center = new ApprovalCenter(stateDir);
    const validated = request({
      validate: () => {
        throw new ApprovalError(400, "files is required");
      }
    });
    const pending = center.submit(validated)!;
    assert.equal(statusOf(() => center.resolve(pending.id, { decision: "allow" }, "agent")), 400);
    assert.equal(center.list().length, 1);
    center.resolve(pending.id, { decision: "deny" }, "agent");

    const gone = request({
      apply: () => {
        throw new Error("webContents destroyed");
      }
    });
    const goneApproval = center.submit(gone)!;
    assert.equal(statusOf(() => center.resolve(goneApproval.id, { decision: "allow" }, "agent")), 410);
    assert.equal(center.list().length, 0);
    assert.equal(center.history(1)[0]?.id, goneApproval.id);
  });

  it("marks requests answered elsewhere without calling the source again", () => {
    const center = new ApprovalCenter(stateDir);
    const req = request();
    const pending = center.submit(req)!;
    const handled = center.markHandled(pending.id, "allow", "agent");
    assert.equal(handled?.decision, "allow");
    assert.equal(req.applied.length, 0);
    assert.equal(statusOf(() => center.resolve(pending.id, { decision: "allow" }, "agent")), 409);
  });

  it("waitFor resolves on a matching request and rejects with 408 on timeout", async () => {
    const center = new ApprovalCenter(stateDir);
    const waiting = center.waitFor({ kind: "file-chooser", spaceId: "ts_1" }, 2_000);
    center.submit(request());
    const chooser = center.submit(request({ kind: "file-chooser", title: "Choose a file to upload" }))!;
    assert.equal((await waiting).id, chooser.id);
    assert.equal((await center.waitFor({ kind: "dialog" }, 10)).kind, "dialog", "existing pending returns immediately");

    await assert.rejects(center.waitFor({ kind: "certificate" }, 30), (err: unknown) => {
      return err instanceof ApprovalError && err.status === 408;
    });
  });

  it("auto-denies after timeoutMs", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gordian-approvals-timeout-"));
    const center = new ApprovalCenter(dir);
    await center.setPolicy({ timeoutMs: 40 });
    const req = request();
    const pending = center.submit(req)!;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(req.applied, [{ decision: "deny" }]);
    assert.equal(center.history(1)[0]?.id, pending.id);
    assert.equal(center.history(1)[0]?.resolvedBy, "timeout");
    await rm(dir, { recursive: true, force: true });
  });
});
