#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { runAdminCommand, runMcp, runProfileAdmin } from "./cli-admin.js";
import {
  CliUsageError,
  formatUsage,
  optBool,
  optString,
  parseCliInvocation,
  type CliInvocation
} from "./cli-args.js";
import { runCliNodeScript } from "./cli-run.js";
import {
  attachCliPage,
  clearCliStore,
  ensureCliTaskSpace,
  loadCliStore,
  runCliDialog,
  runCliHandoff,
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
import { parseTimeoutMs } from "./runtime/timeouts.js";

/** Exit code for malformed invocations (unknown command/flag, missing argument). */
export const EXIT_USAGE = 2;

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let inv: CliInvocation;
  let timeoutMs: number | undefined;
  try {
    inv = parseCliInvocation(argv);
    timeoutMs = parseTimeoutOption(inv);
  } catch (err) {
    return reportUsageError(err);
  }
  if (inv.help || inv.command === "help") {
    process.stdout.write(formatUsage(inv.command === "help" ? inv.positionals[0] : inv.command));
    return 0;
  }
  try {
    return await runCommand(inv, timeoutMs);
  } catch (err) {
    if (err instanceof CliUsageError) {
      return reportUsageError(err);
    }
    throw err;
  }
}

function parseTimeoutOption(inv: CliInvocation): number | undefined {
  try {
    return parseTimeoutMs(optString(inv, "timeout"), "--timeout");
  } catch (err) {
    throw new CliUsageError((err as Error).message, inv.command);
  }
}

function reportUsageError(err: unknown): number {
  if (!(err instanceof CliUsageError)) {
    throw err;
  }
  const hint = err.command ? formatUsage(err.command) : "Run `gordian --help` to list commands.\n";
  process.stderr.write(`gordian: ${err.message}\n${hint}`);
  return EXIT_USAGE;
}

async function runCommand(inv: CliInvocation, timeoutMs: number | undefined): Promise<number> {
  const stateDir = optString(inv, "state-dir") ?? getDefaultStateDir();
  const cmd = inv.command;
  const [sub, ...rest] = inv.positionals;
  const headless = optBool(inv, "headless");
  const newDaemon = (): GordianDaemon =>
    new GordianDaemon({
      stateDir,
      headless,
      detached: true,
      ...(timeoutMs !== undefined ? { requestTimeoutMs: timeoutMs } : {})
    });
  const usage = (message: string): never => {
    throw new CliUsageError(message, cmd);
  };

  if (cmd === "mcp") {
    return runMcp(inv, stateDir);
  }

  if (cmd === "app") {
    const daemon = newDaemon();

    if (sub === "start" || sub === "restart") {
      if (sub === "restart") {
        await daemon.tryAttachExisting({ allowUnresponsive: true });
        await daemon.stop();
        await clearCliStore(stateDir);
      }
      const state = await daemon.start();
      const profileFlag = optString(inv, "profile");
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
      await daemon.disconnect();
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
      await daemon.tryAttachExisting({ allowUnresponsive: true });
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
    if (sub === "import" && optString(inv, "source") === undefined) {
      const source = (optString(inv, "from") ?? "chrome") as LocalBrowserSource;
      const targetProfileId = optString(inv, "name");
      let sourceDir = optString(inv, "source-dir");
      const passwordEnv = optString(inv, "safe-storage-password-env");
      if (!targetProfileId) {
        usage("profile import needs --source <dir|name> (or the older --name <id> form).");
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
        targetProfileId: targetProfileId!,
        stateDir,
        decryptCookies: optBool(inv, "decrypt-cookies"),
        ...(safeStoragePassword !== undefined ? { safeStoragePassword } : {})
      });
      console.log(JSON.stringify(record, null, 2));
      return 0;
    }

    const daemon = newDaemon();
    const adminResult = await runProfileAdmin(inv, daemon);
    if (adminResult !== undefined) {
      return adminResult;
    }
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
      const name = rest[0] ?? optString(inv, "name");
      if (!name) return usage("Missing argument for \"profile create\".");
      await daemon.start();
      const res = await daemon.controlRequest<{ profile: ProfileInfo }>("POST", "/v1/profiles", {
        name,
        switch: optBool(inv, "switch")
      });
      console.log(JSON.stringify(res.profile, null, 2));
      return 0;
    }

    if (sub === "switch") {
      const profileId = rest[0] ?? optString(inv, "name");
      if (!profileId) return usage("Missing argument for \"profile switch\".");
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
    const daemon = newDaemon();
    const evalCode = optString(inv, "eval");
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
    return usage("run needs -e <code>, a script path, or a script on stdin.");
  }

  const daemon = newDaemon();
  const adminResult = await runAdminCommand(inv, daemon, timeoutMs);
  if (adminResult !== undefined) {
    return adminResult;
  }
  const taskName = optString(inv, "task");
  const profileFlag = optString(inv, "profile");
  if (cmd === "dialog") {
    // The dialog blocks the renderer and this new process never saw it open over CDP, so it
    // is answered through the app's pending approval for the tab.
    const dialogTask = taskName ?? (await loadCliStore(stateDir)).activeTask;
    return runCliDialog(daemon, dialogTask, sub === "accept", rest[0]);
  }
  await daemon.start();
  const cdp = await daemon.getClient();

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
        if (!name) return usage("Usage: gordian task new <name> [--profile <id>] [--isolated]");
        const created = await ensureCliTaskSpace({
          daemon,
          taskName: name,
          ...(profileFlag !== undefined ? { profileId: profileFlag } : {}),
          isolated: optBool(inv, "isolated"),
          activate: optBool(inv, "activate")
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
        if (!name) return usage("Usage: gordian task focus <nameOrSpaceId>");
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
        if (!name) return usage(`Usage: gordian task ${sub} <nameOrSpaceId>`);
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
            isolated: optBool(inv, "isolated"),
            activate: optBool(inv, "activate")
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
          activate: optBool(inv, "activate")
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
        if (!selector || !bucket) return usage("Usage: gordian tab switch <indexOrTabId>");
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
      if (!sub) return usage("Usage: gordian open <url>");
      const { page, store, taskName: resolvedTask } = await attachCliPage({
        daemon,
        cdp,
        ...(taskName !== undefined ? { taskName } : {}),
        ...(profileFlag !== undefined ? { profileId: profileFlag } : {}),
        createIfMissing: true,
        isolated: optBool(inv, "isolated"),
        activate: optBool(inv, "activate")
      });
      await page.goto(sub, timeoutMs !== undefined ? { timeoutMs } : {});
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
      const scope = (optString(inv, "scope") ?? "viewport") as
        | "viewport"
        | "full_page"
        | "subtree";
      const root = optString(inv, "root");
      const snap = await page.snapshot({
        scope,
        ...(root !== undefined ? { root } : {}),
        includeSemanticText: !optBool(inv, "interactive")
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
      if (!sub) return usage(`Usage: gordian ${cmd} <refOrSelector>`);
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      if (cmd === "click") await page.click(sub);
      else await page.hover(sub);
      console.log(`${cmd === "click" ? "clicked" : "hovered"} ${sub}`);
      return 0;
    }

    if (cmd === "check" || cmd === "uncheck") {
      if (isRefLike(sub!) && !page.getLastSnapshot()) await page.snapshot();
      if (cmd === "check") await page.check(sub!);
      else await page.uncheck(sub!);
      console.log(`${cmd}ed ${sub}`);
      return 0;
    }

    if (cmd === "fill") {
      const value = rest[0];
      if (!sub || value === undefined) return usage("Usage: gordian fill <refOrSelector> <text>");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      await page.fill(sub, value);
      console.log(`filled ${sub}`);
      return 0;
    }

    if (cmd === "type") {
      const value = rest[0];
      if (!sub || value === undefined) return usage("Usage: gordian type <refOrSelector> <text>");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      await page.type(sub, value);
      console.log(`typed ${sub}`);
      return 0;
    }

    if (cmd === "select") {
      const val = rest[0];
      if (!sub || val === undefined) return usage("Usage: gordian select <refOrSelector> <valueOrLabel>");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      const selected = await page.selectOption(sub, val);
      console.log(JSON.stringify({ selected }, null, 2));
      return 0;
    }

    if (cmd === "upload") {
      if (!sub || rest.length === 0) return usage("Usage: gordian upload <refOrSelector> <filePath>...");
      if (isRefLike(sub) && !page.getLastSnapshot()) await page.snapshot();
      const resolvedFiles = rest.map((f) => path.resolve(f));
      await page.setInputFiles(sub, resolvedFiles);
      console.log(JSON.stringify({ uploaded: resolvedFiles }, null, 2));
      return 0;
    }

    if (cmd === "press") {
      if (!sub) return usage("Usage: gordian press <key> [refOrSelector]");
      if (rest[0] && isRefLike(rest[0]) && !page.getLastSnapshot()) await page.snapshot();
      await page.press(sub, rest[0]);
      console.log(`pressed ${sub}`);
      return 0;
    }

    if (cmd === "scroll") {
      const dx = Number(sub);
      const dy = Number(rest[0]);
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
        return usage("Usage: gordian scroll <dx> <dy> [refOrSelector]");
      }
      if (rest[1] && isRefLike(rest[1]) && !page.getLastSnapshot()) await page.snapshot();
      await page.scroll(dx, dy, rest[1]);
      console.log(`scrolled ${dx},${dy}`);
      return 0;
    }

    if (cmd === "wait") {
      if (!sub) return usage("Usage: gordian wait <msOrSelector>");
      if (/^\d+$/.test(sub)) {
        await page.waitForTimeout(Number.parseInt(sub, 10));
      } else {
        await page.waitForSelector(sub, timeoutMs);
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
        await page.waitForLoadState("load", timeoutMs);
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
      await page.reload(timeoutMs);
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

    if (cmd === "screenshot") {
      if (!sub) return usage("Usage: gordian screenshot <outPath>");
      await page.screenshot({
        path: path.resolve(sub),
        fullPage: optBool(inv, "full-page")
      });
      console.log(path.resolve(sub));
      return 0;
    }

    if (cmd === "eval") {
      if (!sub) return usage("Usage: gordian eval <expression>");
      const value = await page.evaluate(sub);
      console.log(JSON.stringify(value, null, 2));
      return 0;
    }

    return usage(`"${cmd}" needs a subcommand.`);
  } finally {
    await daemon.disconnect();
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
      console.error(`gordian: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
