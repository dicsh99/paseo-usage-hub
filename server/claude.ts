import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PROVIDER_META, type ProviderCard, type QuotaBar, type StatTile } from "../shared/usage";
import { fetchWithTimeout, formatUsd, toneForPercent, type UsageEventRow } from "./types";

const execFileAsync = promisify(execFile);

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

interface ClaudeUsageResponse {
  five_hour?: { utilization?: number | null; resets_at?: string | null } | null;
  seven_day?: { utilization?: number | null; resets_at?: string | null } | null;
  limits?: Array<{
    kind?: string;
    percent?: number | null;
    resets_at?: string | null;
    scope?: { model?: { display_name?: string } };
  }> | null;
  spend?: {
    used?: { amount_minor?: number | null };
  } | null;
}

let cachedCard: { fetchedAtMs: number; card: ProviderCard } | null = null;
let backoffUntilMs = 0;
const fileCache = new Map<string, { mtimeMs: number; size: number; rows: UsageEventRow[] }>();

function parseExpiryMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e11 ? raw * 1000 : raw;
  }
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}

function extractValidClaudeToken(rawJson: string): string | null {
  try {
    const parsed = JSON.parse(rawJson) as {
      claudeAiOauth?: { accessToken?: string; expiresAt?: number | string };
    };
    const oauth = parsed.claudeAiOauth;
    if (!oauth?.accessToken?.trim()) return null;
    const expiresAtMs = parseExpiryMs(oauth.expiresAt);
    if (expiresAtMs !== null && expiresAtMs <= Date.now()) return null;
    return oauth.accessToken.trim();
  } catch {
    return null;
  }
}

function readStatuslineFile(): ClaudeUsageResponse | null {
  const candidates = [
    process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, "paseo-rate-limits.json") : null,
    join(homedir(), ".claude", "paseo-rate-limits.json"),
  ].filter((p): p is string => p !== null);

  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const stat = statSync(path);
      if (Date.now() - stat.mtimeMs > 12 * 60 * 60 * 1000) continue;
      return JSON.parse(readFileSync(path, "utf8")) as ClaudeUsageResponse;
    } catch {
      continue;
    }
  }
  return null;
}

async function readClaudeOAuthToken(): Promise<string | null> {
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync(
        "/usr/bin/security",
        ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        { timeout: 3000 },
      );
      const token = extractValidClaudeToken(stdout.trim());
      if (token) return token;
    } catch {
      // Fall through to JSON files
    }
  }

  const candidates = [
    process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json") : null,
    join(homedir(), ".claude", ".credentials.json"),
    join(homedir(), ".config", "claude", ".credentials.json"),
  ].filter((p): p is string => p !== null);

  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const token = extractValidClaudeToken(readFileSync(path, "utf8"));
      if (token) return token;
    } catch {
      continue;
    }
  }

  return null;
}

function buildClaudeCard(data: ClaudeUsageResponse, nowIso: string): ProviderCard {
  const bars: QuotaBar[] = [];
  const stats: StatTile[] = [];

  const sessionPct =
    typeof data.five_hour?.utilization === "number" ? data.five_hour.utilization : null;
  const weeklyPct =
    typeof data.seven_day?.utilization === "number" ? data.seven_day.utilization : null;

  if (sessionPct !== null || data.five_hour?.resets_at) {
    bars.push({
      id: "session",
      label: "Session (5h)",
      group: null,
      percent: sessionPct !== null ? Math.round(sessionPct * 10) / 10 : null,
      usedText: sessionPct !== null ? `${Math.round(sessionPct)}%` : null,
      limitText: null,
      remainingText: sessionPct !== null ? `${Math.max(0, Math.round(100 - sessionPct))}% left` : null,
      resetsAt: data.five_hour?.resets_at ?? null,
      tone: toneForPercent(sessionPct),
    });
  }

  if (weeklyPct !== null || data.seven_day?.resets_at) {
    bars.push({
      id: "weekly",
      label: "Weekly (7d)",
      group: null,
      percent: weeklyPct !== null ? Math.round(weeklyPct * 10) / 10 : null,
      usedText: weeklyPct !== null ? `${Math.round(weeklyPct)}%` : null,
      limitText: null,
      remainingText: weeklyPct !== null ? `${Math.max(0, Math.round(100 - weeklyPct))}% left` : null,
      resetsAt: data.seven_day?.resets_at ?? null,
      tone: toneForPercent(weeklyPct),
    });
  }

  for (const entry of data.limits ?? []) {
    if (entry.kind !== "weekly_scoped" || typeof entry.percent !== "number") continue;
    const modelName = entry.scope?.model?.display_name ?? "Model";
    bars.push({
      id: `scoped-${modelName}`,
      label: `${modelName} · Weekly`,
      group: null,
      percent: Math.round(entry.percent * 10) / 10,
      usedText: `${Math.round(entry.percent)}%`,
      limitText: null,
      remainingText: `${Math.max(0, Math.round(100 - entry.percent))}% left`,
      resetsAt: entry.resets_at ?? null,
      tone: toneForPercent(entry.percent),
    });
  }

  const extraMinor = data.spend?.used?.amount_minor;
  if (typeof extraMinor === "number" && Number.isFinite(extraMinor) && extraMinor > 0) {
    stats.push({
      label: "Extra usage",
      value: formatUsd(extraMinor / 100),
      subtext: "overage spend",
    });
  }

  return {
    id: "claude",
    name: PROVIDER_META.claude.label,
    accentColor: PROVIDER_META.claude.color,
    planLabel: "OAuth",
    status: "ok",
    error: null,
    heroValue: sessionPct !== null ? `${Math.round(sessionPct)}%` : weeklyPct !== null ? `${Math.round(weeklyPct)}%` : "0%",
    heroSubtext: sessionPct !== null ? "session window used" : "weekly window used",
    bars,
    stats,
    updatedAt: nowIso,
  };
}

export async function fetchClaudeCard(force = false): Promise<ProviderCard | null> {
  const nowIso = new Date().toISOString();

  // Local statusline file is always fresh and never hits Anthropic rate limits
  const statusline = readStatuslineFile();
  if (statusline) {
    const card = buildClaudeCard(statusline, nowIso);
    cachedCard = { fetchedAtMs: Date.now(), card };
    return card;
  }

  // Respect 429 backoff even on manual refresh
  if (Date.now() < backoffUntilMs) {
    return cachedCard ? cachedCard.card : null;
  }

  if (!force && cachedCard && Date.now() - cachedCard.fetchedAtMs < CACHE_TTL_MS) {
    return cachedCard.card;
  }

  const token = await readClaudeOAuthToken();
  if (!token) return null;

  try {
    const response = await fetchWithTimeout(
      CLAUDE_USAGE_URL,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "anthropic-beta": "oauth-2025-04-20",
        },
      },
      10_000,
    );

    if (response.status === 429) {
      const retryAfterSec = Number(response.headers.get("retry-after"));
      const waitMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0 && retryAfterSec <= 21_600
          ? retryAfterSec * 1000
          : 15 * 60 * 1000;
      backoffUntilMs = Date.now() + waitMs;
      if (cachedCard) return cachedCard.card;
      return {
        id: "claude",
        name: PROVIDER_META.claude.label,
        accentColor: PROVIDER_META.claude.color,
        planLabel: null,
        status: "error",
        error: `Rate limited by Anthropic (HTTP 429). Retrying in ${Math.ceil(waitMs / 60_000)}m.`,
        heroValue: null,
        heroSubtext: null,
        bars: [],
        stats: [],
        updatedAt: nowIso,
      };
    }

    if (!response.ok) {
      if (cachedCard) return cachedCard.card;
      return {
        id: "claude",
        name: PROVIDER_META.claude.label,
        accentColor: PROVIDER_META.claude.color,
        planLabel: null,
        status: "error",
        error: `Anthropic usage returned HTTP ${response.status}. Run \`claude\` to refresh login.`,
        heroValue: null,
        heroSubtext: null,
        bars: [],
        stats: [],
        updatedAt: nowIso,
      };
    }

    const data = (await response.json()) as ClaudeUsageResponse;
    const card = buildClaudeCard(data, nowIso);
    cachedCard = { fetchedAtMs: Date.now(), card };
    return card;
  } catch (error) {
    if (cachedCard) return cachedCard.card;
    return {
      id: "claude",
      name: PROVIDER_META.claude.label,
      accentColor: PROVIDER_META.claude.color,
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

function collectJsonlFiles(dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

function parseClaudeFile(text: string): UsageEventRow[] {
  const rows: UsageEventRow[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"usage":{')) continue;
    let parsed: {
      timestamp?: string;
      requestId?: string;
      costUSD?: number | null;
      message?: {
        id?: string;
        model?: string;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
      };
    };
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const usage = parsed.message?.usage;
    if (!usage || !parsed.timestamp) continue;
    const model = parsed.message?.model?.trim() || "unknown";
    if (model === "<synthetic>") continue;
    const tsMs = Date.parse(parsed.timestamp);
    if (Number.isNaN(tsMs)) continue;

    const inputTokens = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    const cachedTokens = usage.cache_read_input_tokens ?? 0;
    const outputTokens = usage.output_tokens ?? 0;
    const id = parsed.message?.id?.trim() || parsed.requestId?.trim();

    rows.push({
      providerId: "claude",
      model,
      timestampMs: tsMs,
      dedupKey: id ? `claude:${id}` : null,
      inputTokens,
      outputTokens,
      cachedTokens,
      costUsd: typeof parsed.costUSD === "number" ? parsed.costUSD : null,
    });
  }
  return rows;
}

export function scanClaudeHistory(fromMs: number): UsageEventRow[] {
  const roots = [
    process.env.CLAUDE_CONFIG_DIR?.trim(),
    join(homedir(), ".claude"),
    join(homedir(), ".config", "claude"),
  ].filter((p): p is string => Boolean(p));

  const files: string[] = [];
  for (const root of new Set(roots)) {
    collectJsonlFiles(join(root, "projects"), files);
  }

  const byKey = new Map<string, UsageEventRow>();
  const unkeyed: UsageEventRow[] = [];

  for (const path of new Set(files)) {
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.size === 0 || stat.mtimeMs < fromMs || stat.size > MAX_TRANSCRIPT_BYTES) continue;

    let fileRows: UsageEventRow[];
    const cached = fileCache.get(path);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      fileRows = cached.rows;
    } else {
      try {
        fileRows = parseClaudeFile(readFileSync(path, "utf8"));
        fileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, rows: fileRows });
      } catch {
        continue;
      }
    }

    for (const row of fileRows) {
      if (row.timestampMs < fromMs) continue;
      if (!row.dedupKey) {
        unkeyed.push(row);
        continue;
      }
      const existing = byKey.get(row.dedupKey);
      const rowTotal = row.inputTokens + row.outputTokens + row.cachedTokens;
      const existingTotal = existing
        ? existing.inputTokens + existing.outputTokens + existing.cachedTokens
        : -1;
      if (rowTotal > existingTotal) {
        byKey.set(row.dedupKey, row);
      }
    }
  }

  return [...byKey.values(), ...unkeyed];
}
