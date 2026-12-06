import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { PROVIDER_META, type ProviderCard, type QuotaBar, type StatTile } from "../shared/usage";
import { fetchWithTimeout, formatUsd, toneForPercent, type UsageEventRow } from "./types";

const execFileAsync = promisify(execFile);

const SUMMARY_URL = "https://cursor.com/api/usage-summary";
const EVENTS_URL = "https://cursor.com/api/dashboard/get-filtered-usage-events";
const CACHE_TTL_MS = 2 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface CursorCookieAuth {
  cookie: string;
}

interface CursorSummaryResponse {
  billingCycleStart?: string;
  billingCycleEnd?: string;
  membershipType?: string;
  individualUsage?: {
    overall?: {
      enabled?: boolean;
      used?: number;
      limit?: number;
      remaining?: number;
    };
    plan?: {
      enabled?: boolean;
      used?: number;
      limit?: number;
      remaining?: number;
    };
  };
  teamUsage?: {
    onDemand?: {
      enabled?: boolean;
      used?: number;
      limit?: number;
      remaining?: number;
    };
  };
}

interface CursorFilteredEvent {
  timestamp?: string | number;
  model?: string;
  usageEventId?: string;
  chargedCents?: number | null;
  tokenUsage?: {
    inputTokens?: number | null;
    outputTokens?: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
    totalCents?: number | null;
  } | null;
}

let cachedCard: { fetchedAtMs: number; card: ProviderCard } | null = null;
let cachedEvents: { fetchedAtMs: number; rows: UsageEventRow[] } | null = null;

async function readCursorToken(): Promise<string | null> {
  for (const envKey of ["CURSOR_ACCESS_TOKEN", "CURSOR_TOKEN"]) {
    const val = process.env[envKey]?.trim();
    if (val) return val;
  }

  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync(
        "/usr/bin/security",
        ["find-generic-password", "-s", "cursor-access-token", "-w"],
        { timeout: 3000 },
      );
      const token = stdout.trim();
      if (token.length > 0) return token;
    } catch {
      // Fall through to JSON files and state.vscdb
    }
  } else if (process.platform === "linux") {
    for (const args of [
      ["lookup", "service", "cursor-access-token"],
      ["lookup", "application", "cursor-access-token"],
      ["lookup", "service", "cursor-access-token", "account", "cursor-user"],
    ]) {
      try {
        const { stdout } = await execFileAsync("secret-tool", args, { timeout: 3000 });
        const token = stdout.trim();
        if (token.length > 0) return token;
      } catch {
        // Try next source
      }
    }
  }

  const jsonCandidates = [
    process.env.CURSOR_HOME ? join(process.env.CURSOR_HOME, "auth.json") : null,
    join(homedir(), ".config", "cursor", "auth.json"),
    join(homedir(), ".cursor", "auth.json"),
  ].filter((p): p is string => p !== null);

  for (const path of jsonCandidates) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as {
        accessToken?: string;
        access_token?: string;
      };
      const token = (parsed.accessToken ?? parsed.access_token)?.trim();
      if (token) return token;
    } catch {
      continue;
    }
  }

  const vscdbCandidates = [
    join(homedir(), "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb"),
    join(homedir(), ".config", "Cursor", "User", "globalStorage", "state.vscdb"),
    process.env.APPDATA
      ? join(process.env.APPDATA, "Cursor", "User", "globalStorage", "state.vscdb")
      : null,
  ].filter((p): p is string => p !== null);

  for (const path of vscdbCandidates) {
    if (!existsSync(path)) continue;
    try {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const row = db
          .prepare("SELECT value FROM ItemTable WHERE key = 'cursorAuth/accessToken'")
          .get() as { value?: unknown } | undefined;
        if (typeof row?.value === "string" && row.value.trim().length > 0) {
          return row.value.trim();
        }
      } finally {
        db.close();
      }
    } catch {
      continue;
    }
  }

  return null;
}

async function resolveCursorAuth(): Promise<CursorCookieAuth | null> {
  const token = await readCursorToken();
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      sub?: string;
    };
    const userId = (payload.sub ?? "").split("|").pop()?.trim();
    if (!userId) return null;
    return {
      cookie: `WorkosCursorSessionToken=${userId}%3A%3A${token}`,
    };
  } catch {
    return null;
  }
}

function titleCasePlan(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 1).toUpperCase() + trimmed.slice(1);
}

export async function fetchCursorCard(force = false): Promise<ProviderCard | null> {
  if (!force && cachedCard && Date.now() - cachedCard.fetchedAtMs < CACHE_TTL_MS) {
    return cachedCard.card;
  }

  const nowIso = new Date().toISOString();
  const auth = await resolveCursorAuth();
  if (!auth) return null;

  try {
    const response = await fetchWithTimeout(
      SUMMARY_URL,
      {
        method: "GET",
        headers: {
          Cookie: auth.cookie,
          Accept: "application/json",
          Origin: "https://cursor.com",
        },
      },
      10_000,
    );

    if (!response.ok) {
      return {
        id: "cursor",
        name: PROVIDER_META.cursor.label,
        accentColor: PROVIDER_META.cursor.color,
        planLabel: null,
        status: "error",
        error: `Cursor dashboard returned HTTP ${response.status}. Sign in with cursor-agent or Cursor.`,
        heroValue: null,
        heroSubtext: null,
        bars: [],
        stats: [],
        updatedAt: nowIso,
      };
    }

    const data = (await response.json()) as CursorSummaryResponse;
    const individual = data.individualUsage?.overall ?? data.individualUsage?.plan;
    const team = data.teamUsage?.onDemand;
    const resetsAt = data.billingCycleEnd ?? null;

    const bars: QuotaBar[] = [];
    const stats: StatTile[] = [];
    let heroValue: string | null = null;
    let heroSubtext: string | null = null;

    if (individual && typeof individual.used === "number") {
      const used = individual.used / 100;
      const limit = typeof individual.limit === "number" && individual.limit > 0 ? individual.limit / 100 : null;
      const remaining =
        typeof individual.remaining === "number"
          ? individual.remaining / 100
          : limit !== null
            ? Math.max(0, limit - used)
            : null;
      const percent = limit !== null ? Math.min(100, Math.max(0, (used / limit) * 100)) : null;

      heroValue = formatUsd(used);
      heroSubtext = limit !== null ? `of ${formatUsd(limit)} this cycle` : "spent this cycle";

      bars.push({
        id: "individual",
        label: "Individual limit",
        group: null,
        percent: percent !== null ? Math.round(percent * 10) / 10 : null,
        usedText: formatUsd(used),
        limitText: limit !== null ? formatUsd(limit) : null,
        remainingText: remaining !== null ? `${formatUsd(remaining)} left` : null,
        resetsAt,
        tone: toneForPercent(percent),
      });

      if (remaining !== null) {
        stats.push({
          label: "Remaining",
          value: formatUsd(remaining),
          subtext: percent !== null ? `${(100 - percent).toFixed(1)}% headroom` : null,
        });
      }
    }

    if (team && typeof team.used === "number" && typeof team.limit === "number" && team.limit > 0) {
      const used = team.used / 100;
      const limit = team.limit / 100;
      const remaining = typeof team.remaining === "number" ? team.remaining / 100 : Math.max(0, limit - used);
      const percent = Math.min(100, Math.max(0, (used / limit) * 100));

      bars.push({
        id: "team-on-demand",
        label: "Team on-demand",
        group: null,
        percent: Math.round(percent * 10) / 10,
        usedText: formatUsd(used),
        limitText: formatUsd(limit),
        remainingText: `${formatUsd(remaining)} left`,
        resetsAt,
        tone: toneForPercent(percent),
      });
    }

    const card: ProviderCard = {
      id: "cursor",
      name: PROVIDER_META.cursor.label,
      accentColor: PROVIDER_META.cursor.color,
      planLabel: titleCasePlan(data.membershipType),
      status: "ok",
      error: null,
      heroValue,
      heroSubtext,
      bars,
      stats,
      updatedAt: nowIso,
    };

    cachedCard = { fetchedAtMs: Date.now(), card };
    return card;
  } catch (error) {
    return {
      id: "cursor",
      name: PROVIDER_META.cursor.label,
      accentColor: PROVIDER_META.cursor.color,
      planLabel: null,
      status: "error",
      error: error instanceof Error ? error.message : String(error),
      heroValue: null,
      heroSubtext: null,
      bars: [],
      stats: [],
      updatedAt: nowIso,
    };
  }
}

export async function fetchCursorHistory(fromMs: number, force = false): Promise<UsageEventRow[]> {
  if (!force && cachedEvents && Date.now() - cachedEvents.fetchedAtMs < CACHE_TTL_MS) {
    return cachedEvents.rows.filter((row) => row.timestampMs >= fromMs);
  }

  const auth = await resolveCursorAuth();
  if (!auth) return [];

  const nowMs = Date.now();
  const thirtyDaysAgoMs = nowMs - 30 * DAY_MS;
  const rows: UsageEventRow[] = [];

  try {
    const pageSize = 500;
    const maxPages = 4;
    for (let page = 1; page <= maxPages; page += 1) {
      const response = await fetchWithTimeout(
        EVENTS_URL,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Origin: "https://cursor.com",
            Cookie: auth.cookie,
          },
          body: JSON.stringify({
            startDate: String(thirtyDaysAgoMs),
            endDate: String(nowMs),
            page,
            pageSize,
          }),
        },
        10_000,
      );
      if (!response.ok) break;
      const data = (await response.json()) as {
        totalUsageEventsCount?: number;
        usageEventsDisplay?: CursorFilteredEvent[];
      };
      const events = data.usageEventsDisplay ?? [];
      for (const event of events) {
        const tsMs = Number(event.timestamp);
        if (!Number.isFinite(tsMs) || tsMs <= 0) continue;
        const tu = event.tokenUsage ?? {};
        const inputTokens = Number(tu.inputTokens ?? 0) || 0;
        const outputTokens = Number(tu.outputTokens ?? 0) || 0;
        const cacheRead = Number(tu.cacheReadTokens ?? 0) || 0;
        const cacheWrite = Number(tu.cacheWriteTokens ?? 0) || 0;
        const costCents =
          typeof event.chargedCents === "number"
            ? event.chargedCents
            : typeof tu.totalCents === "number"
              ? tu.totalCents
              : null;

        rows.push({
          providerId: "cursor",
          model: (event.model ?? "unknown").trim() || "unknown",
          timestampMs: tsMs,
          dedupKey: event.usageEventId ? `cursor:${event.usageEventId}` : null,
          inputTokens: inputTokens + cacheWrite,
          outputTokens,
          cachedTokens: cacheRead,
          costUsd: costCents !== null ? costCents / 100 : null,
        });
      }
      const total = Number(data.totalUsageEventsCount ?? 0);
      if (events.length < pageSize || rows.length >= total) break;
    }

    cachedEvents = { fetchedAtMs: Date.now(), rows };
  } catch {
    if (cachedEvents) {
      return cachedEvents.rows.filter((row) => row.timestampMs >= fromMs);
    }
  }

  return rows.filter((row) => row.timestampMs >= fromMs);
}
