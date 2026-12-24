import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ProfileInfo } from "./types.js";

const PROFILE_PALETTE = [
  "#60A5FA",
  "#34D399",
  "#F59E0B",
  "#F472B6",
  "#A78BFA",
  "#38BDF8",
  "#FB7185",
  "#4ADE80"
] as const;

export const MAX_PROFILE_ID_LENGTH = 48;
export const DEFAULT_PROFILE_ID = "default";

interface PersistedProfilesFile {
  activeProfileId: string;
  profiles: ProfileInfo[];
}

export function sanitizeProfileId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) {
    throw new Error(`Invalid profile id: "${raw}"`);
  }
  return cleaned.slice(0, MAX_PROFILE_ID_LENGTH);
}

export function getProfilePartition(profileId: string): string {
  return `persist:${profileId}`;
}

export function buildCleanChromeUserAgent(rawUserAgent: string): string {
  return rawUserAgent
    .replace(/\s*Gordian\/[^\s]+/gi, "")
    .replace(/\s*Electron\/[^\s]+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export class ProfileManager {
  private readonly stateDir: string;
  private readonly filePath: string;
  private profiles = new Map<string, ProfileInfo>();
  private activeProfileId = DEFAULT_PROFILE_ID;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.filePath = path.join(stateDir, "profiles.json");
  }

  async init(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true });
    if (existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as PersistedProfilesFile;
        if (Array.isArray(parsed.profiles)) {
          for (const profile of parsed.profiles) {
            if (profile && typeof profile.id === "string" && profile.id.length > 0) {
              this.profiles.set(profile.id, {
                id: profile.id,
                name: profile.name || profile.id,
                color: profile.color || PROFILE_PALETTE[0],
                partition: getProfilePartition(profile.id),
                createdAt: profile.createdAt || new Date().toISOString()
              });
            }
          }
        }
        if (
          typeof parsed.activeProfileId === "string" &&
          this.profiles.has(parsed.activeProfileId)
        ) {
          this.activeProfileId = parsed.activeProfileId;
        }
      } catch {
        // Recover cleanly from corrupt profiles file.
      }
    }

    if (!this.profiles.has(DEFAULT_PROFILE_ID)) {
      this.profiles.set(DEFAULT_PROFILE_ID, {
        id: DEFAULT_PROFILE_ID,
        name: "Default",
        color: PROFILE_PALETTE[0],
        partition: getProfilePartition(DEFAULT_PROFILE_ID),
        createdAt: new Date().toISOString()
      });
    }

    if (!this.profiles.has(this.activeProfileId)) {
      this.activeProfileId = DEFAULT_PROFILE_ID;
    }

    await this.persist();
  }

  list(): ProfileInfo[] {
    return [...this.profiles.values()];
  }

  get(profileId: string): ProfileInfo | undefined {
    return this.profiles.get(profileId);
  }

  getActiveProfileId(): string {
    return this.activeProfileId;
  }

  async ensureProfile(idOrName: string, displayName?: string): Promise<ProfileInfo> {
    const id = sanitizeProfileId(idOrName);
    const existing = this.profiles.get(id);
    if (existing) {
      return existing;
    }
    const color = PROFILE_PALETTE[this.profiles.size % PROFILE_PALETTE.length]!;
    const created: ProfileInfo = {
      id,
      name: (displayName ?? idOrName).trim() || id,
      color,
      partition: getProfilePartition(id),
      createdAt: new Date().toISOString()
    };
    this.profiles.set(id, created);
    await this.persist();
    return created;
  }

  async setActiveProfile(profileId: string): Promise<ProfileInfo> {
    const id = sanitizeProfileId(profileId);
    const existing = this.profiles.get(id);
    if (!existing) {
      throw new Error(`Profile not found: ${id}`);
    }
    this.activeProfileId = id;
    await this.persist();
    return existing;
  }

  async deleteProfile(profileId: string): Promise<void> {
    if (profileId === DEFAULT_PROFILE_ID) {
      throw new Error("Cannot delete the default profile.");
    }
    if (!this.profiles.has(profileId)) {
      throw new Error(`Profile not found: ${profileId}`);
    }
    this.profiles.delete(profileId);
    if (this.activeProfileId === profileId) {
      this.activeProfileId = DEFAULT_PROFILE_ID;
    }
    await this.persist();
  }

  private async persist(): Promise<void> {
    const payload: PersistedProfilesFile = {
      activeProfileId: this.activeProfileId,
      profiles: this.list()
    };
    await writeFile(this.filePath, JSON.stringify(payload, null, 2), "utf8");
  }
}
