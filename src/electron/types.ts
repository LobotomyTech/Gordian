import type { PendingApproval } from "./contracts.js";

export interface ProfileInfo {
  id: string;
  name: string;
  color: string;
  partition: string;
  createdAt: string;
}

export type TaskOwnership = "agent" | "human";

export interface TabInfo {
  tabId: string;
  label: string;
  targetId: string;
  profileId: string;
  /** Null when this is a normal human browsing tab; set when owned by a TaskSpace. */
  spaceId: string | null;
  url: string;
  title: string;
  favicon: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  createdAt: string;
}

export interface TaskSpaceInfo {
  spaceId: string;
  name: string;
  profileId: string;
  partition: string;
  isolated: boolean;
  ownership: TaskOwnership;
  activeTabId: string | null;
  tabCount: number;
  createdAt: string;
}

export interface BrowserStateSnapshot {
  appVersion: string;
  chromiumVersion: string;
  electronVersion: string;
  controlUrl: string;
  cdpPort: number;
  webSocketDebuggerUrl: string;
  activeProfileId: string;
  /** Null when viewing human tabs of activeProfileId; set when viewing a TaskSpace. */
  activeSpaceId: string | null;
  activeTabId: string | null;
  sidebarOpen: boolean;
  profiles: ProfileInfo[];
  taskSpaces: TaskSpaceInfo[];
  /** Tabs currently displayed in the active workspace (either active profile's human tabs or active TaskSpace). */
  visibleTabs: TabInfo[];
  /** All tabs across profiles and task spaces. */
  allTabs: TabInfo[];
  /** Confirmations waiting for a human or agent decision. */
  pendingApprovals: PendingApproval[];
}

export interface DesktopStateRecord {
  pid: number;
  controlPort: number;
  controlUrl: string;
  cdpPort: number;
  webSocketDebuggerUrl: string;
  stateDir: string;
  userDataDir: string;
  executablePath: string;
  headless: boolean;
  startedAt: string;
  engine: "electron";
}

export interface CreateTaskSpaceParams {
  name?: string;
  profileId?: string;
  isolated?: boolean;
  initialUrl?: string;
  activate?: boolean;
}

export interface CreateTabParams {
  url?: string;
  profileId?: string;
  spaceId?: string | null;
  activate?: boolean;
}
