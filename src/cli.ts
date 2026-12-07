#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  attachCliPage,
  clearCliStore,
  getCliFlag,
  getCliFlags,
  hasCliFlag,
  loadCliStore,
  parseCliArgs,
  runCliHandoff,
  runCliNodeScript,
  saveCliStore,
  seedProfileCookiesIntoContext
} from "./cli-state.js";
import { injectCookiesViaCdp } from "./context/cookie-import.js";
import type { SeedCookie } from "./context/isolation.js";
import {
  discoverLocalBrowserProfiles,
  importLocalBrowserProfile,
  listManagedProfiles,
  type LocalBrowserSource
} from "./context/profile-store.js";
import { AgentiumDaemon, getDefaultStateDir } from "./daemon/daemon.js";
import { ExtensionManager, buildExtensionPageUrl } from "./extensions/manager.js";
import { AgentiumPage } from "./runtime/page.js";

function printUsage(): void {
  console.log(`Agentium CLI v0.3 - Agent-native Chromium runtime

Usage:
  agentium daemon start [--headless] [--headful] [--profile <id>] [--extension <dir>]... [--load-profile-extensions] [--state-dir <dir>]
  agentium daemon restart [--headless] [--headful] [--profile <id>] [--extension <dir>]... [--load-profile-extensions] [--state-dir <dir>]
  agentium daemon headful|headless [--state-dir <dir>]
  agentium daemon status|stop [--state-dir <dir>]
  agentium profile discover|list [--state-dir <dir>]
  agentium profile import --from <chrome|ego|custom> --name <id> [--source-dir <dir>] [--decrypt-cookies] [--safe-storage-password-env <VAR>] [--state-dir <dir>]
  agentium ext load <dir> | uninstall <id> | open <extensionId> [pagePath]
  agentium open <url> [--task <name>] [--isolated]
  agentium snapshot [--interactive] [--scope <viewport|full_page|subtree>] [--root <@eN>]
  agentium click|hover <refOrSelector>
  agentium fill <refOrSelector> <text>
  agentium select <refOrSelector> <valueOrLabel>
  agentium upload <refOrSelector> <filePath>...
  agentium press <key> [refOrSelector]
  agentium scroll <dx> <dy> [refOrSelector]
  agentium wait <msOrSelector>
  agentium back | reload | url | title | text [refOrSelector]
  agentium screenshot <outPath> [--full-page]
  agentium eval <expression>
  agentium dialog <accept|dismiss> [promptText]
  agentium tab list | new [url] | switch <indexOrTargetId> | close [indexOrTargetId]
  agentium task list | close <name>
  agentium handoff [--wait] [--headful] [--port <port>] [--ttl <sec>]
  agentium run [-e <code> | <script.mjs> | -]
`);
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function switchDaemonHeadless(
  daemon: AgentiumDaemon,
  headless: boolean
): Promise<number> {
  const existing = await daemon.tryAttachExisting();
  if (!existing) {
    throw new Error("No running Agentium daemon found. Run `agentium daemon start` first.");
  }

  const store = await loadCliStore(daemon.stateDir);
  const activeTask = store.activeTask ?? "default";
  const bucket = store.tasks[activeTask];
  const activeTab = bucket?.tabs.find((t) => t.targetId === bucket.activeTargetId);

  const client = await daemon.getClient();
  let currentUrl = activeTab?.url;
  if (activeTab?.targetId) {
    try {
      const attached = await client.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: activeTab.targetId,
        flatten: true
      });
      const page = new AgentiumPage({
        cdp: client,
        sessionId: attached.sessionId,
        targetId: activeTab.targetId,
        browserContextId: bucket!.browserContextId,
        label: activeTask
      });
      currentUrl = await page.url();
    } catch {
      // Fallback to stored URL if live target query fails.
    }
  }
  await client.close().catch(() => undefined);

  const nextDaemon = new AgentiumDaemon({
    stateDir: daemon.stateDir,
    userDataDir: existing.userDataDir,
    headless,
    detached: true
  });
  await nextDaemon.tryAttachExisting();
  const nextState = await nextDaemon.setHeadless(headless);
  await clearCliStore(daemon.stateDir);

  if (currentUrl && currentUrl !== "about:blank") {
    const cdp = await nextDaemon.getClient();
    const { page } = await attachCliPage({
      daemon: nextDaemon,
      cdp,
      taskName: activeTask,
      createIfMissing: true
    });
    await page.goto(currentUrl);
    await cdp.close();
  }

  console.log(
    JSON.stringify(
      {
        status: "running",
        ...nextState,
        restoredUrl: currentUrl ?? null
      },
      null,
      2
    )
  );
  return 0;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.positionals.length === 0 || hasCliFlag(parsed, "--help") || hasCliFlag(parsed, "-h")) {
    printUsage();
    return 0;
  }

  const stateDir = getCliFlag(parsed, "--state-dir") ?? getDefaultStateDir();
  const [cmd, sub, ...rest] = parsed.positionals;

  if (cmd === "daemon") {
    const profileFlag = getCliFlag(parsed, "--profile");
    const explicitHeadless = hasCliFlag(parsed, "--headless");
    const explicitHeadful = hasCliFlag(parsed, "--headful");
    const requestedHeadless = explicitHeadless ? true : false;

    const buildDaemonForStart = async (): Promise<AgentiumDaemon> => {
      const probe = new AgentiumDaemon({ stateDir, detached: true });
      const existing = await probe.tryAttachExisting();
      const userDataDir = profileFlag
        ? path.join(stateDir, "profiles", profileFlag)
        : (existing?.userDataDir ?? path.join(stateDir, "profiles", "default"));
      if (sub === "restart" && existing) {
        await probe.stop();
        await clearCliStore(stateDir);
      } else if (existing) {
        const probeClient = await probe.getClient().catch(() => undefined);
        await probeClient?.close().catch(() => undefined);
      }
      const effectiveHeadless =
        explicitHeadless || explicitHeadful
          ? requestedHeadless
          : (sub === "restart" && existing ? existing.headless : false);
      return new AgentiumDaemon({
        stateDir,
        userDataDir,
        headless: effectiveHeadless,
        detached: true
      });
    };

    const daemon = new AgentiumDaemon({
      stateDir,
      userDataDir: path.join(stateDir, "profiles", profileFlag ?? "default"),
      headless: requestedHeadless,
      detached: true
    });

    if (sub === "start" || sub === "restart") {
      const targetDaemon = await buildDaemonForStart();
      const state =
        sub === "start" && (explicitHeadless || explicitHeadful)
          ? await targetDaemon.setHeadless(requestedHeadless)
          : await targetDaemon.start();
      const cdp = await targetDaemon.getClient();
      const version = await cdp.send<{ product: string }>("Browser.getVersion");

      const extMgr = new ExtensionManager();
      const extensionDirs = getCliFlags(parsed, "--extension");
      const explicitReport = await extMgr.loadMany(cdp, extensionDirs);
      const profileReport = hasCliFlag(parsed, "--load-profile-extensions")
        ? await extMgr.loadFromProfileDir(cdp, path.join(state.userDataDir, "Default"))
        : { loaded: [], failed: [] };

      let injectedCookieCount = 0;
      const cookieTemplatePath = path.join(state.userDataDir, "agentium-cookies.json");
      if (existsSync(cookieTemplatePath)) {
        const cookies = JSON.parse(await readFile(cookieTemplatePath, "utf8")) as SeedCookie[];
        injectedCookieCount = await injectCookiesViaCdp(cdp, cookies);
      }

      console.log(
        JSON.stringify(
          {
            status: "running",
            ...state,
            product: version.product,
            injectedCookieCount,
            extensions: {
              loaded: [...explicitReport.loaded, ...profileReport.loaded],
              failed: [...explicitReport.failed, ...profileReport.failed]
            }
          },
          null,
          2
        )
      );
      await cdp.close();
      return 0;
    }

    if (sub === "headful" || sub === "headless") {
      return switchDaemonHeadless(daemon, sub === "headless");
    }

    if (sub === "status") {
      const existing = await daemon.tryAttachExisting();
      if (!existing) {
        console.log(JSON.stringify({ status: "stopped" }, null, 2));
        return 0;
      }
      const cdp = await daemon.getClient();
      const version = await cdp.send<{ product: string }>("Browser.getVersion");
      console.log(JSON.stringify({ status: "running", ...existing, product: version.product }, null, 2));
      await cdp.close();
      return 0;
    }

    if (sub === "stop") {
      await daemon.tryAttachExisting();
      await daemon.stop();
      await clearCliStore(stateDir);
      console.log(JSON.stringify({ status: "stopped" }, null, 2));
      return 0;
    }
  }

  if (cmd === "profile") {
    if (sub === "discover") {
      const result = await discoverLocalBrowserProfiles();
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    if (sub === "list") {
      const profiles = await listManagedProfiles(stateDir);
      console.log(JSON.stringify(profiles, null, 2));
      return 0;
    }
    if (sub === "import") {
      const source = (getCliFlag(parsed, "--from") ?? "chrome") as LocalBrowserSource;
      const targetProfileId = getCliFlag(parsed, "--name");
      let sourceDir = getCliFlag(parsed, "--source-dir");
      const passwordEnv = getCliFlag(parsed, "--safe-storage-password-env");
      if (!targetProfileId) {
        throw new Error("Missing required flag: --name <id>");
      }
      if (!sourceDir) {
        const discovered = await discoverLocalBrowserProfiles();
        const match = discovered.profiles.find((d) => d.source === source);
        if (!match) {
          const warn = discovered.warnings.find((w) => w.source === source);
          throw new Error(
            warn
              ? warn.message
              : `No local ${source} profile found; specify --source-dir explicitly.`
          );
        }
        sourceDir = match.sourceDir;
      }
      const safeStoragePassword = passwordEnv ? process.env[passwordEnv] : undefined;
      if (passwordEnv && !safeStoragePassword) {
        throw new Error(`Environment variable "${passwordEnv}" is not set.`);
      }
      const record = await importLocalBrowserProfile({
        source,
        sourceDir,
        targetProfileId,
        stateDir,
        decryptCookies: hasCliFlag(parsed, "--decrypt-cookies"),
        ...(safeStoragePassword !== undefined ? { safeStoragePassword } : {})
      });
      console.log(JSON.stringify(record, null, 2));
      return 0;
    }
  }

  if (cmd === "run") {
    const daemon = new AgentiumDaemon({ stateDir, detached: true });
    const evalCode = getCliFlag(parsed, "-e") ?? getCliFlag(parsed, "--eval");
    if (evalCode !== undefined) {
      return runCliNodeScript({ daemon, code: evalCode });
    }
    if (sub && sub !== "-") {
      return runCliNodeScript({ daemon, scriptPath: sub });
    }
    if (sub === "-" || !process.stdin.isTTY) {
      const stdinCode = await readStdinText();
      return runCliNodeScript({ daemon, code: stdinCode });
    }
    throw new Error("Usage: agentium run [-e <code> | <script.mjs> | -]");
  }

  const daemon = new AgentiumDaemon({ stateDir, detached: true });
  await daemon.start();
  const cdp = await daemon.getClient();
  const taskName = getCliFlag(parsed, "--task");

  try {
    if (cmd === "ext") {
      const extMgr = new ExtensionManager();
      if (sub === "load") {
        const dir = rest[0];
        if (!dir) throw new Error("Usage: agentium ext load <dir>");
        const loaded = await extMgr.loadUnpacked(cdp, dir);
        console.log(JSON.stringify(loaded, null, 2));
        return 0;
      }
      if (sub === "uninstall") {
        const id = rest[0];
        if (!id) throw new Error("Usage: agentium ext uninstall <id>");
        await extMgr.uninstall(cdp, id);
        console.log(JSON.stringify({ uninstalled: id }, null, 2));
        return 0;
      }
      if (sub === "open") {
        const id = rest[0];
        const pagePath = rest[1] ?? "popup.html";
        if (!id) throw new Error("Usage: agentium ext open <extensionId> [pagePath]");
        const url = buildExtensionPageUrl(id, pagePath);
        const created = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url,
          background: true
        });
        const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: created.targetId,
          flatten: true
        });
        const store = await loadCliStore(stateDir);
        const bucket = store.tasks.default ?? { browserContextId: "default", tabs: [] };
        bucket.tabs.push({ targetId: created.targetId, url });
        bucket.activeTargetId = created.targetId;
        store.tasks.default = bucket;
        store.activeTask = "default";
        await saveCliStore(stateDir, store);

        const page = new AgentiumPage({
          cdp,
          sessionId: attached.sessionId,
          targetId: created.targetId,
          browserContextId: "default",
          label: "ext",
          stealth: false
        });
        await page.init();
        await page.waitForLoadState();
        console.log((await page.snapshot()).formatText());
        return 0;
      }
    }

    if (cmd === "handoff") {
      const port = Number.parseInt(getCliFlag(parsed, "--port") ?? "43110", 10);
      const ttlSeconds = Number.parseInt(getCliFlag(parsed, "--ttl") ?? "600", 10);
      const host = getCliFlag(parsed, "--host") ?? "127.0.0.1";
      return await runCliHandoff({
        daemon,
        cdp,
        ...(taskName !== undefined ? { taskName } : {}),
        headful: hasCliFlag(parsed, "--headful"),
        wait: hasCliFlag(parsed, "--wait"),
        port,
        host,
        ttlSeconds
      });
    }

    if (cmd === "task") {
      const store = await loadCliStore(stateDir);
      if (sub === "list") {
        console.log(JSON.stringify(store, null, 2));
        return 0;
      }
      if (sub === "close") {
        const targetTask = rest[0] ?? taskName ?? store.activeTask;
        const bucket = store.tasks[targetTask];
        if (!bucket) throw new Error(`Unknown CLI task: ${targetTask}`);
        if (bucket.browserContextId !== "default") {
          await cdp
            .send("Target.disposeBrowserContext", { browserContextId: bucket.browserContextId })
            .catch(() => undefined);
        }
        delete store.tasks[targetTask];
        if (store.activeTask === targetTask) {
          store.activeTask = Object.keys(store.tasks)[0] ?? "default";
        }
        await saveCliStore(stateDir, store);
        console.log(JSON.stringify({ closedTask: targetTask, activeTask: store.activeTask }, null, 2));
        return 0;
      }
    }

    if (cmd === "tab") {
      const store = await loadCliStore(stateDir);
      const activeTask = taskName ?? store.activeTask ?? "default";
      let bucket = store.tasks[activeTask];

      if (sub === "list") {
        console.log(JSON.stringify({ task: activeTask, ...(bucket ?? { tabs: [] }) }, null, 2));
        return 0;
      }
      if (sub === "new") {
        if (!bucket) {
          const ctx = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", {
            disposeOnDetach: false
          });
          await seedProfileCookiesIntoContext(daemon, cdp, ctx.browserContextId);
          bucket = { browserContextId: ctx.browserContextId, tabs: [] };
          store.tasks[activeTask] = bucket;
        }
        const created = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          browserContextId: bucket.browserContextId,
          background: true
        });
        bucket.tabs.push({ targetId: created.targetId });
        bucket.activeTargetId = created.targetId;
        store.activeTask = activeTask;
        await saveCliStore(stateDir, store);

        if (rest[0]) {
          const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
            targetId: created.targetId,
            flatten: true
          });
          const page = new AgentiumPage({
            cdp,
            sessionId: attached.sessionId,
            targetId: created.targetId,
            browserContextId: bucket.browserContextId,
            label: activeTask
          });
          await page.goto(rest[0]);
          const snap = await page.snapshot();
          const tabRec = bucket.tabs.find((t) => t.targetId === created.targetId);
          if (tabRec) tabRec.url = await page.url();
          bucket.lastRefs = page.exportSnapshotRefs();
          await saveCliStore(stateDir, store);
          console.log(snap.formatText());
        } else {
          console.log(JSON.stringify({ targetId: created.targetId }, null, 2));
        }
        return 0;
      }
      if (sub === "switch") {
        const selector = rest[0];
        if (!selector || !bucket) throw new Error("Usage: agentium tab switch <indexOrTargetId>");
        const idx = /^\d+$/.test(selector) ? Number.parseInt(selector, 10) : -1;
        const found = idx >= 0 ? bucket.tabs[idx] : bucket.tabs.find((t) => t.targetId === selector);
        if (!found) throw new Error(`Tab not found: ${selector}`);
        bucket.activeTargetId = found.targetId;
        store.activeTask = activeTask;
        await saveCliStore(stateDir, store);
        console.log(JSON.stringify({ activeTargetId: found.targetId, url: found.url }, null, 2));
        return 0;
      }
      if (sub === "close") {
        if (!bucket) throw new Error(`No tabs in task: ${activeTask}`);
        const selector = rest[0];
        const idx = selector && /^\d+$/.test(selector) ? Number.parseInt(selector, 10) : -1;
        const targetId = selector
          ? idx >= 0
            ? bucket.tabs[idx]?.targetId
            : selector
          : bucket.activeTargetId;
        if (!targetId) throw new Error("No target tab to close");
        await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
        bucket.tabs = bucket.tabs.filter((t) => t.targetId !== targetId);
        if (bucket.activeTargetId === targetId) {
          bucket.activeTargetId = bucket.tabs[0]?.targetId;
        }
        await saveCliStore(stateDir, store);
        console.log(JSON.stringify({ closedTargetId: targetId, activeTargetId: bucket.activeTargetId ?? null }, null, 2));
        return 0;
      }
    }

    if (cmd === "open") {
      if (!sub) throw new Error("Usage: agentium open <url>");
      const { page, store, taskName: resolvedTask } = await attachCliPage({
        daemon,
        cdp,
        ...(taskName !== undefined ? { taskName } : {}),
        createIfMissing: true,
        isolated: hasCliFlag(parsed, "--isolated")
      });
      await page.goto(sub);
      const snap = await page.snapshot();
      const bucket = store.tasks[resolvedTask];
      if (bucket) {
        const activeTab = bucket.tabs.find((t) => t.targetId === page.targetId);
        if (activeTab) activeTab.url = await page.url();
        bucket.lastRefs = page.exportSnapshotRefs();
        await saveCliStore(stateDir, store);
      }
      console.log(snap.formatText());
      return 0;
    }

    const { page, store, taskName: resolvedTask } = await attachCliPage({
      daemon,
      cdp,
      ...(taskName !== undefined ? { taskName } : {}),
      createIfMissing: false
    });

    if (cmd === "snapshot") {
      const scope = (getCliFlag(parsed, "--scope") ?? "viewport") as
        | "viewport"
        | "full_page"
        | "subtree";
      const root = getCliFlag(parsed, "--root");
      const snap = await page.snapshot({
        scope,
        ...(root !== undefined ? { root } : {}),
        includeSemanticText: !hasCliFlag(parsed, "--interactive")
      });
      const bucket = store.tasks[resolvedTask];
      if (bucket) {
        bucket.lastRefs = page.exportSnapshotRefs();
        await saveCliStore(stateDir, store);
      }
      console.log(snap.formatText());
      return 0;
    }

    if (cmd === "click" || cmd === "hover") {
      if (!sub) throw new Error(`Usage: agentium ${cmd} <refOrSelector>`);
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      if (cmd === "click") await page.click(sub);
      else await page.hover(sub);
      console.log(`${cmd === "click" ? "clicked" : "hovered"} ${sub}`);
      return 0;
    }

    if (cmd === "fill") {
      const value = rest[0];
      if (!sub || value === undefined) throw new Error("Usage: agentium fill <refOrSelector> <text>");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      await page.fill(sub, value);
      console.log(`filled ${sub}`);
      return 0;
    }

    if (cmd === "select") {
      const val = rest[0];
      if (!sub || val === undefined) throw new Error("Usage: agentium select <refOrSelector> <valueOrLabel>");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      const selected = await page.selectOption(sub, val);
      console.log(JSON.stringify({ selected }, null, 2));
      return 0;
    }

    if (cmd === "upload") {
      if (!sub || rest.length === 0) throw new Error("Usage: agentium upload <refOrSelector> <filePath>...");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      const resolvedFiles = rest.map((f) => path.resolve(f));
      await page.setInputFiles(sub, resolvedFiles);
      console.log(JSON.stringify({ uploaded: resolvedFiles }, null, 2));
      return 0;
    }

    if (cmd === "press") {
      if (!sub) throw new Error("Usage: agentium press <key> [refOrSelector]");
      if (rest[0] && isRefLike(rest[0]) && !page.getLastSnapshot()) await page.snapshot();
      await page.press(sub, rest[0]);
      console.log(`pressed ${sub}`);
      return 0;
    }

    if (cmd === "scroll") {
      const dx = Number(sub);
      const dy = Number(rest[0]);
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
        throw new Error("Usage: agentium scroll <dx> <dy> [refOrSelector]");
      }
      if (rest[1] && isRefLike(rest[1]) && !page.getLastSnapshot()) await page.snapshot();
      await page.scroll(dx, dy, rest[1]);
      console.log(`scrolled ${dx},${dy}`);
      return 0;
    }

    if (cmd === "wait") {
      if (!sub) throw new Error("Usage: agentium wait <msOrSelector>");
      if (/^\d+$/.test(sub)) {
        await page.waitForTimeout(Number.parseInt(sub, 10));
      } else {
        await page.waitForSelector(sub);
      }
      console.log(`waited ${sub}`);
      return 0;
    }

    if (cmd === "back") {
      await page.back();
      const snap = await page.snapshot();
      const bucket = store.tasks[resolvedTask];
      if (bucket) {
        bucket.lastRefs = page.exportSnapshotRefs();
        await saveCliStore(stateDir, store);
      }
      console.log(snap.formatText());
      return 0;
    }

    if (cmd === "reload") {
      await page.reload();
      const snap = await page.snapshot();
      const bucket = store.tasks[resolvedTask];
      if (bucket) {
        bucket.lastRefs = page.exportSnapshotRefs();
        await saveCliStore(stateDir, store);
      }
      console.log(snap.formatText());
      return 0;
    }

    if (cmd === "url") {
      console.log(await page.url());
      return 0;
    }

    if (cmd === "title") {
      console.log(await page.title());
      return 0;
    }

    if (cmd === "text") {
      if (sub && isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      console.log(await page.text(sub));
      return 0;
    }

    if (cmd === "dialog") {
      if (sub === "accept") {
        await page.acceptDialog(rest[0]);
        console.log("accepted dialog");
        return 0;
      }
      if (sub === "dismiss") {
        await page.dismissDialog();
        console.log("dismissed dialog");
        return 0;
      }
      throw new Error("Usage: agentium dialog <accept|dismiss> [promptText]");
    }

    if (cmd === "screenshot") {
      if (!sub) throw new Error("Usage: agentium screenshot <outPath>");
      await page.screenshot({
        path: path.resolve(sub),
        fullPage: hasCliFlag(parsed, "--full-page")
      });
      console.log(path.resolve(sub));
      return 0;
    }

    if (cmd === "eval") {
      if (!sub) throw new Error("Usage: agentium eval <expression>");
      const value = await page.evaluate(sub);
      console.log(JSON.stringify(value, null, 2));
      return 0;
    }

    printUsage();
    return 1;
  } finally {
    await cdp.close();
  }
}

function isRefLike(target: string): boolean {
  return (
    target.startsWith("@") ||
    /^e\d+$/.test(target) ||
    /^ref=e?\d+$/.test(target)
  );
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(process.argv[1]).endsWith(path.join("dist", "src", "cli.js"));
if (isEntrypoint) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
