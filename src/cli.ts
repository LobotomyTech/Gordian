#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  attachCliPage,
  clearCliStore,
  ensureCliTaskSpace,
  getCliFlag,
  hasCliFlag,
  loadCliStore,
  parseCliArgs,
  runCliHandoff,
  runCliNodeScript,
  saveCliStore
} from "./cli-state.js";
import {
  discoverLocalBrowserProfiles,
  importLocalBrowserProfile,
  listManagedProfiles,
  type LocalBrowserSource
} from "./context/profile-store.js";
import { GordianDaemon, getDefaultStateDir } from "./daemon/daemon.js";
import type { BrowserStateSnapshot, ProfileInfo, TabInfo, TaskSpaceInfo } from "./electron/types.js";
import { GordianPage } from "./runtime/page.js";

function printUsage(): void {
  console.log(`Gordian CLI v0.4 - Built-in Electron/Chromium Desktop Browser & Agent Control

Usage:
  gordian app|daemon start [--headless] [--profile <id>] [--state-dir <dir>]
  gordian app|daemon restart [--headless] [--state-dir <dir>]
  gordian app|daemon status|stop|focus [--state-dir <dir>]
  gordian profile list | create <name> [--switch] | switch <id> | discover | import ...
  gordian task list | new <name> [--profile <id>] [--isolated] | focus <name> | takeover <name> | resume <name> | close <name>
  gordian tab list | new [url] | switch <indexOrTabId> | close [indexOrTabId]
  gordian open <url> [--task <name>] [--profile <id>] [--isolated]
  gordian snapshot [--interactive] [--scope <viewport|full_page|subtree>] [--root <@eN>]
  gordian click|hover <refOrSelector>
  gordian fill <refOrSelector> <text>
  gordian type <refOrSelector> <text>
  gordian select <refOrSelector> <valueOrLabel>
  gordian upload <refOrSelector> <filePath>...
  gordian press <key> [refOrSelector]
  gordian scroll <dx> <dy> [refOrSelector]
  gordian wait <msOrSelector>
  gordian back | forward | reload | url | title | text [refOrSelector]
  gordian screenshot <outPath> [--full-page]
  gordian eval <expression>
  gordian dialog <accept|dismiss> [promptText]
  gordian handoff [--task <name>]
  gordian run [-e <code> | <script.mjs> | -]
`);
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.positionals.length === 0 || hasCliFlag(parsed, "--help") || hasCliFlag(parsed, "-h")) {
    printUsage();
    return 0;
  }

  const stateDir = getCliFlag(parsed, "--state-dir") ?? getDefaultStateDir();
  const [cmd, sub, ...rest] = parsed.positionals;
  const headless = hasCliFlag(parsed, "--headless");

  if (cmd === "daemon" || cmd === "app") {
    const daemon = new GordianDaemon({
      stateDir,
      headless,
      detached: true
    });

    if (sub === "start" || sub === "restart") {
      if (sub === "restart") {
        await daemon.tryAttachExisting();
        await daemon.stop();
        await clearCliStore(stateDir);
      }
      const state = await daemon.start();
      const profileFlag = getCliFlag(parsed, "--profile");
      if (profileFlag) {
        await daemon.controlRequest("POST", "/v1/profiles", {
          name: profileFlag,
          switch: true
        });
      }
      const browserState = await daemon.controlRequest<BrowserStateSnapshot>("GET", "/v1/state");
      console.log(
        JSON.stringify(
          {
            status: "running",
            ...state,
            chromiumVersion: browserState.chromiumVersion,
            electronVersion: browserState.electronVersion,
            activeProfileId: browserState.activeProfileId
          },
          null,
          2
        )
      );
      const client = await daemon.getClient().catch(() => undefined);
      await client?.close().catch(() => undefined);
      return 0;
    }

    if (sub === "status") {
      const existing = await daemon.tryAttachExisting();
      if (!existing) {
        console.log(JSON.stringify({ status: "stopped" }, null, 2));
        return 0;
      }
      const browserState = await daemon.controlRequest<BrowserStateSnapshot>("GET", "/v1/state");
      console.log(
        JSON.stringify(
          {
            status: "running",
            ...existing,
            chromiumVersion: browserState.chromiumVersion,
            electronVersion: browserState.electronVersion,
            activeProfileId: browserState.activeProfileId,
            activeSpaceId: browserState.activeSpaceId,
            tabCount: browserState.allTabs.length,
            taskSpaceCount: browserState.taskSpaces.length
          },
          null,
          2
        )
      );
      return 0;
    }

    if (sub === "focus") {
      await daemon.start();
      await daemon.controlRequest("POST", "/v1/window/focus");
      console.log(JSON.stringify({ focused: true }, null, 2));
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

    const daemon = new GordianDaemon({ stateDir, headless, detached: true });
    const existing = await daemon.tryAttachExisting();

    if (sub === "list") {
      if (existing) {
        const res = await daemon.controlRequest<{
          activeProfileId: string;
          profiles: ProfileInfo[];
        }>("GET", "/v1/profiles");
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }
      const profiles = await listManagedProfiles(stateDir);
      console.log(JSON.stringify({ profiles }, null, 2));
      return 0;
    }

    if (sub === "create") {
      const name = rest[0] ?? getCliFlag(parsed, "--name");
      if (!name) throw new Error("Usage: gordian profile create <name> [--switch]");
      await daemon.start();
      const res = await daemon.controlRequest<{ profile: ProfileInfo }>("POST", "/v1/profiles", {
        name,
        switch: hasCliFlag(parsed, "--switch")
      });
      console.log(JSON.stringify(res.profile, null, 2));
      return 0;
    }

    if (sub === "switch") {
      const profileId = rest[0] ?? getCliFlag(parsed, "--name");
      if (!profileId) throw new Error("Usage: gordian profile switch <id>");
      await daemon.start();
      const state = await daemon.controlRequest<BrowserStateSnapshot>(
        "POST",
        "/v1/profiles/switch",
        { profileId }
      );
      console.log(
        JSON.stringify(
          { activeProfileId: state.activeProfileId, activeTabId: state.activeTabId },
          null,
          2
        )
      );
      return 0;
    }
  }

  if (cmd === "run") {
    const daemon = new GordianDaemon({ stateDir, headless, detached: true });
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
    throw new Error("Usage: gordian run [-e <code> | <script.mjs> | -]");
  }

  const daemon = new GordianDaemon({ stateDir, headless, detached: true });
  await daemon.start();
  const cdp = await daemon.getClient();
  const taskName = getCliFlag(parsed, "--task");
  const profileFlag = getCliFlag(parsed, "--profile");

  try {
    if (cmd === "handoff") {
      return await runCliHandoff({
        daemon,
        ...(taskName !== undefined ? { taskName } : {})
      });
    }

    if (cmd === "task") {
      if (sub === "list") {
        const live = await daemon.controlRequest<{
          activeSpaceId: string | null;
          taskSpaces: TaskSpaceInfo[];
        }>("GET", "/v1/taskspaces");
        console.log(JSON.stringify(live, null, 2));
        return 0;
      }

      if (sub === "new") {
        const name = rest[0] ?? taskName;
        if (!name) throw new Error("Usage: gordian task new <name> [--profile <id>] [--isolated]");
        const created = await ensureCliTaskSpace({
          daemon,
          taskName: name,
          ...(profileFlag !== undefined ? { profileId: profileFlag } : {}),
          isolated: hasCliFlag(parsed, "--isolated"),
          activate: true
        });
        const store = await loadCliStore(stateDir);
        store.tasks[name] = {
          spaceId: created.taskSpace.spaceId,
          profileId: created.taskSpace.profileId,
          browserContextId: created.taskSpace.partition,
          activeTargetId: created.tab.targetId,
          activeTabId: created.tab.tabId,
          tabs: [
            {
              tabId: created.tab.tabId,
              targetId: created.tab.targetId,
              label: created.tab.label,
              url: created.tab.url
            }
          ]
        };
        store.activeTask = name;
        await saveCliStore(stateDir, store);
        console.log(JSON.stringify(created, null, 2));
        return 0;
      }

      if (sub === "focus") {
        const name = rest[0] ?? taskName;
        if (!name) throw new Error("Usage: gordian task focus <nameOrSpaceId>");
        const state = await daemon.controlRequest<BrowserStateSnapshot>(
          "POST",
          `/v1/taskspaces/${encodeURIComponent(name)}/activate`
        );
        console.log(
          JSON.stringify(
            { activeSpaceId: state.activeSpaceId, activeTabId: state.activeTabId },
            null,
            2
          )
        );
        return 0;
      }

      if (sub === "takeover" || sub === "resume") {
        const name = rest[0] ?? taskName;
        if (!name) throw new Error(`Usage: gordian task ${sub} <nameOrSpaceId>`);
        const ownership = sub === "takeover" ? "human" : "agent";
        const res = await daemon.controlRequest<{ taskSpace: TaskSpaceInfo }>(
          "POST",
          `/v1/taskspaces/${encodeURIComponent(name)}/ownership`,
          { ownership }
        );
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }

      if (sub === "close") {
        const store = await loadCliStore(stateDir);
        const targetTask = rest[0] ?? taskName ?? store.activeTask;
        const bucket = store.tasks[targetTask];
        const spaceRef = bucket?.spaceId ?? targetTask;
        await daemon.controlRequest("DELETE", `/v1/taskspaces/${encodeURIComponent(spaceRef)}`);
        delete store.tasks[targetTask];
        if (store.activeTask === targetTask) {
          store.activeTask = Object.keys(store.tasks)[0] ?? "default";
        }
        await saveCliStore(stateDir, store);
        console.log(
          JSON.stringify({ closedTask: targetTask, activeTask: store.activeTask }, null, 2)
        );
        return 0;
      }
    }

    if (cmd === "tab") {
      const store = await loadCliStore(stateDir);
      const activeTask = taskName ?? store.activeTask ?? "default";
      let bucket = store.tasks[activeTask];

      if (sub === "list") {
        const query = bucket?.spaceId ? `?spaceId=${encodeURIComponent(bucket.spaceId)}` : "";
        const res = await daemon.controlRequest<{ activeTabId: string | null; tabs: TabInfo[] }>(
          "GET",
          `/v1/tabs${query}`
        );
        console.log(JSON.stringify({ task: activeTask, ...res }, null, 2));
        return 0;
      }

      if (sub === "new") {
        if (!bucket) {
          const created = await ensureCliTaskSpace({
            daemon,
            taskName: activeTask,
            ...(profileFlag !== undefined ? { profileId: profileFlag } : {}),
            isolated: hasCliFlag(parsed, "--isolated"),
            activate: true
          });
          bucket = {
            spaceId: created.taskSpace.spaceId,
            profileId: created.taskSpace.profileId,
            browserContextId: created.taskSpace.partition,
            activeTargetId: created.tab.targetId,
            activeTabId: created.tab.tabId,
            tabs: [
              {
                tabId: created.tab.tabId,
                targetId: created.tab.targetId,
                label: created.tab.label,
                url: created.tab.url
              }
            ]
          };
          store.tasks[activeTask] = bucket;
          store.activeTask = activeTask;
        }

        const { tab } = await daemon.controlRequest<{ tab: TabInfo }>("POST", "/v1/tabs", {
          spaceId: bucket.spaceId,
          url: "about:blank",
          activate: true
        });

        bucket.tabs.push({
          tabId: tab.tabId,
          targetId: tab.targetId,
          label: tab.label,
          url: tab.url
        });
        bucket.activeTabId = tab.tabId;
        bucket.activeTargetId = tab.targetId;
        store.activeTask = activeTask;
        await saveCliStore(stateDir, store);

        if (rest[0]) {
          const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
            targetId: tab.targetId,
            flatten: true
          });
          const page = new GordianPage({
            cdp,
            sessionId: attached.sessionId,
            targetId: tab.targetId,
            browserContextId: bucket.browserContextId,
            label: tab.label
          });
          await page.init();
          await page.goto(rest[0]);
          const snap = await page.snapshot();
          const tabRec = bucket.tabs.find((t) => t.tabId === tab.tabId);
          if (tabRec) tabRec.url = await page.url();
          bucket.lastRefs = page.exportSnapshotRefs();
          await saveCliStore(stateDir, store);
          console.log(snap.formatText());
        } else {
          console.log(JSON.stringify(tab, null, 2));
        }
        return 0;
      }

      if (sub === "switch") {
        const selector = rest[0];
        if (!selector || !bucket) throw new Error("Usage: gordian tab switch <indexOrTabId>");
        const idx = /^\d+$/.test(selector) ? Number.parseInt(selector, 10) : -1;
        const found =
          idx >= 0
            ? bucket.tabs[idx]
            : bucket.tabs.find(
                (t) => t.tabId === selector || t.targetId === selector || t.label === selector
              );
        if (!found) throw new Error(`Tab not found: ${selector}`);
        await daemon.controlRequest("POST", `/v1/tabs/${encodeURIComponent(found.tabId)}/activate`);
        bucket.activeTabId = found.tabId;
        bucket.activeTargetId = found.targetId;
        store.activeTask = activeTask;
        await saveCliStore(stateDir, store);
        console.log(JSON.stringify(found, null, 2));
        return 0;
      }

      if (sub === "close") {
        if (!bucket) throw new Error(`No tabs in task: ${activeTask}`);
        const selector = rest[0];
        const idx = selector && /^\d+$/.test(selector) ? Number.parseInt(selector, 10) : -1;
        const found = selector
          ? idx >= 0
            ? bucket.tabs[idx]
            : bucket.tabs.find(
                (t) => t.tabId === selector || t.targetId === selector || t.label === selector
              )
          : bucket.tabs.find((t) => t.tabId === bucket!.activeTabId);
        if (!found) throw new Error("No target tab to close");
        await daemon.controlRequest("DELETE", `/v1/tabs/${encodeURIComponent(found.tabId)}`);
        bucket.tabs = bucket.tabs.filter((t) => t.tabId !== found.tabId);
        if (bucket.activeTabId === found.tabId) {
          bucket.activeTabId = bucket.tabs[0]?.tabId;
          bucket.activeTargetId = bucket.tabs[0]?.targetId;
        }
        await saveCliStore(stateDir, store);
        console.log(
          JSON.stringify(
            { closedTabId: found.tabId, activeTabId: bucket.activeTabId ?? null },
            null,
            2
          )
        );
        return 0;
      }
    }

    if (cmd === "open") {
      if (!sub) throw new Error("Usage: gordian open <url>");
      const { page, store, taskName: resolvedTask } = await attachCliPage({
        daemon,
        cdp,
        ...(taskName !== undefined ? { taskName } : {}),
        ...(profileFlag !== undefined ? { profileId: profileFlag } : {}),
        createIfMissing: true,
        isolated: hasCliFlag(parsed, "--isolated"),
        activate: !hasCliFlag(parsed, "--background")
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

    const { page, store, taskName: resolvedTask, tabId } = await attachCliPage({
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
      if (!sub) throw new Error(`Usage: gordian ${cmd} <refOrSelector>`);
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      if (cmd === "click") await page.click(sub);
      else await page.hover(sub);
      console.log(`${cmd === "click" ? "clicked" : "hovered"} ${sub}`);
      return 0;
    }

    if (cmd === "fill") {
      const value = rest[0];
      if (!sub || value === undefined) throw new Error("Usage: gordian fill <refOrSelector> <text>");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      await page.fill(sub, value);
      console.log(`filled ${sub}`);
      return 0;
    }

    if (cmd === "type") {
      const value = rest[0];
      if (!sub || value === undefined) throw new Error("Usage: gordian type <refOrSelector> <text>");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      await page.type(sub, value);
      console.log(`typed ${sub}`);
      return 0;
    }

    if (cmd === "select") {
      const val = rest[0];
      if (!sub || val === undefined) throw new Error("Usage: gordian select <refOrSelector> <valueOrLabel>");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      const selected = await page.selectOption(sub, val);
      console.log(JSON.stringify({ selected }, null, 2));
      return 0;
    }

    if (cmd === "upload") {
      if (!sub || rest.length === 0) throw new Error("Usage: gordian upload <refOrSelector> <filePath>...");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      const resolvedFiles = rest.map((f) => path.resolve(f));
      await page.setInputFiles(sub, resolvedFiles);
      console.log(JSON.stringify({ uploaded: resolvedFiles }, null, 2));
      return 0;
    }

    if (cmd === "press") {
      if (!sub) throw new Error("Usage: gordian press <key> [refOrSelector]");
      if (rest[0] && isRefLike(rest[0]) && !page.getLastSnapshot()) await page.snapshot();
      await page.press(sub, rest[0]);
      console.log(`pressed ${sub}`);
      return 0;
    }

    if (cmd === "scroll") {
      const dx = Number(sub);
      const dy = Number(rest[0]);
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
        throw new Error("Usage: gordian scroll <dx> <dy> [refOrSelector]");
      }
      if (rest[1] && isRefLike(rest[1]) && !page.getLastSnapshot()) await page.snapshot();
      await page.scroll(dx, dy, rest[1]);
      console.log(`scrolled ${dx},${dy}`);
      return 0;
    }

    if (cmd === "wait") {
      if (!sub) throw new Error("Usage: gordian wait <msOrSelector>");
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

    if (cmd === "forward") {
      if (tabId) {
        await daemon.controlRequest("POST", `/v1/tabs/${encodeURIComponent(tabId)}/forward`);
        await page.waitForLoadState();
      }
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
      throw new Error("Usage: gordian dialog <accept|dismiss> [promptText]");
    }

    if (cmd === "screenshot") {
      if (!sub) throw new Error("Usage: gordian screenshot <outPath>");
      await page.screenshot({
        path: path.resolve(sub),
        fullPage: hasCliFlag(parsed, "--full-page")
      });
      console.log(path.resolve(sub));
      return 0;
    }

    if (cmd === "eval") {
      if (!sub) throw new Error("Usage: gordian eval <expression>");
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
