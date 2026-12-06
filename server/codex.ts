import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROVIDER_META, type ProviderCard, type QuotaBar, type StatTile } from "../shared/usage";
import { fetchWithTimeout, formatUsd, toneForPercent, type UsageEventRow } from "./types";

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

interface CodexUsageResponse {
  plan_type?: string;
  rate_limit?: {
    primary_window?: {
      used_percent?: number | null;
      reset_at?: number | string | null;
    } | null;
    secondary_window?: {
      used_percent?: number | null;
      reset_at?: number | string | null;
    } | null;
  } | null;
  code_review_rate_limit?: {
    primary_window?: {
      used_percent?: number | null;
      reset_at?: number | string | null;
    } | null;
  } | null;
  credits?: {
    balance?: number | string | null;
  } | null;
  rate_limit_reset_credits?: {
    available_count?: number | null;
  } | null;
}

let cachedCard: { fetchedAtMs: number; card: ProviderCard } | null = null;
const fileCache = new Map<string, { mtimeMs: number; size: number; rows: UsageEventRow[] }>();

function readCodexToken(): string | null {
  const candidates = [
    process.env.CODEX_HOME ? join(process.env.CODEX_HOME, "auth.json") : null,
    join(homedir(), ".codex", "auth.json"),
    join(homedir(), ".config", "codex", "auth.json"),
  ].filter((p): p is string => p !== null);

  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as {
        tokens?: { access_token?: string };
      };
      const token = parsed.tokens?.access_token?.trim();
      if (token) return token;
    } catch {
      continue;
    }
  }
  return null;
}

function normalizeResetIso(raw: number | string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw < 1e11 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

export async function fetchCodexCard(force = false): Promise<ProviderCard | null> {
  if (!force && cachedCard && Date.now() - cachedCard.fetchedAtMs < CACHE_TTL_MS) {
    return cachedCard.card;
  }

  const token = readCodexToken();
  if (!token) return null;

  const nowIso = new Date().toISOString();

  try {
    const response = await fetchWithTimeout(
      CODEX_USAGE_URL,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      },
      10_000,
    );

    if (!response.ok) {
      return {
        id: "codex",
        name: PROVIDER_META.codex.label,
        accentColor: PROVIDER_META.codex.color,
        planLabel: null,
        status: "error",
        error: `Codex usage returned HTTP ${response.status}. Run \`codex\` to refresh login.`,
        heroValue: null,
        heroSubtext: null,
        bars: [],
        stats: [],
        updatedAt: nowIso,
      };
    }

    const data = (await response.json()) as CodexUsageResponse;
    const bars: QuotaBar[] = [];
    const stats: StatTile[] = [];

    const primary = data.rate_limit?.primary_window;
    const secondary = data.rate_limit?.secondary_window;
    const review = data.code_review_rate_limit?.primary_window;

    const primaryPct = typeof primary?.used_percent === "number" ? primary.used_percent : null;
    const secondaryPct = typeof secondary?.used_percent === "number" ? secondary.used_percent : null;
    const reviewPct = typeof review?.used_percent === "number" ? review.used_percent : null;

    bars.push({
      id: "session",
      label: "Session (5h)",
      group: null,
      percent: primaryPct,
      usedText: primaryPct !== null ? `${Math.round(primaryPct)}%` : null,
      limitText: null,
      remainingText: primaryPct !== null ? `${Math.max(0, Math.round(100 - primaryPct))}% left` : null,
      resetsAt: normalizeResetIso(primary?.reset_at),
      tone: toneForPercent(primaryPct),
    });

    if (secondaryPct !== null || secondary?.reset_at) {
      bars.push({
        id: "weekly",
        label: "Weekly",
        group: null,
        percent: secondaryPct,
        usedText: secondaryPct !== null ? `${Math.round(secondaryPct)}%` : null,
        limitText: null,
        remainingText: secondaryPct !== null ? `${Math.max(0, Math.round(100 - secondaryPct))}% left` : null,
        resetsAt: normalizeResetIso(secondary?.reset_at),
        tone: toneForPercent(secondaryPct),
      });
    }

    if (reviewPct !== null) {
      bars.push({
        id: "code-review",
        label: "Code review",
        group: null,
        percent: reviewPct,
        usedText: `${Math.round(reviewPct)}%`,
        limitText: null,
        remainingText: `${Math.max(0, Math.round(100 - reviewPct))}% left`,
        resetsAt: normalizeResetIso(review?.reset_at),
        tone: toneForPercent(reviewPct),
      });
    }

    const creditsNum = Number(data.credits?.balance);
    if (Number.isFinite(creditsNum)) {
      stats.push({
        label: "Credits",
        value: formatUsd(creditsNum),
        subtext: "prepaid balance",
      });
    }

    const banked = data.rate_limit_reset_credits?.available_count;
    if (typeof banked === "number" && Number.isFinite(banked)) {
      stats.push({
        label: "Banked resets",
        value: String(banked),
        subtext: "saved resets",
      });
    }

    const planLabel = data.plan_type
      ? data.plan_type.slice(0, 1).toUpperCase() + data.plan_type.slice(1)
      : null;

    const card: ProviderCard = {
      id: "codex",
      name: PROVIDER_META.codex.label,
      accentColor: PROVIDER_META.codex.color,
      planLabel,
      status: "ok",
      error: null,
      heroValue: primaryPct !== null ? `${Math.round(primaryPct)}%` : "0%",
      heroSubtext: "session window used",
      bars,
      stats,
      updatedAt: nowIso,
    };

    cachedCard = { fetchedAtMs: Date.now(), card };
    return card;
  } catch (error) {
    return {
      id: "codex",
      name: PROVIDER_META.codex.label,
      accentColor: PROVIDER_META.codex.color,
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

function parseCodexFile(text: string): UsageEventRow[] {
  const rows: UsageEventRow[] = [];
  let model = "unknown";
  for (const line of text.split("\n")) {
    if (!line.includes('"last_token_usage"') && !line.includes('"turn_context"')) continue;
    let parsed: {
      timestamp?: string;
      created_at?: string;
      createdAt?: string;
      payload?: {
        model?: string;
        info?: {
          last_token_usage?: {
            input_tokens?: number;
            cached_input_tokens?: number;
            cache_write_input_tokens?: number;
            output_tokens?: number;
            total_tokens?: number;
          };
        };
      };
    };
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed.payload?.model && parsed.payload.model.trim().length > 0) {
      model = parsed.payload.model.trim();
      continue;
    }
    const usage = parsed.payload?.info?.last_token_usage;
    if (!usage) continue;
    const stamp = parsed.timestamp ?? parsed.created_at ?? parsed.createdAt;
    if (!stamp) continue;
    const tsMs = Date.parse(stamp);
    if (Number.isNaN(tsMs)) continue;

    const inputTokens = (usage.input_tokens ?? 0) + (usage.cache_write_input_tokens ?? 0);
    const cachedTokens = usage.cached_input_tokens ?? 0;
    const outputTokens = usage.output_tokens ?? 0;
    const dedupKey = `codex:${stamp}|${model}|${inputTokens}|${cachedTokens}|${outputTokens}`;

    rows.push({
      providerId: "codex",
      model,
      timestampMs: tsMs,
      dedupKey,
      inputTokens,
      outputTokens,
      cachedTokens,
      costUsd: null,
    });
  }
  return rows;
}

export function scanCodexHistory(fromMs: number): UsageEventRow[] {
  const root = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const files: string[] = [];
  collectJsonlFiles(join(root, "sessions"), files);
  collectJsonlFiles(join(root, "archived_sessions"), files);

  const seen = new Set<string>();
  const rows: UsageEventRow[] = [];

  for (const path of files) {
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
        fileRows = parseCodexFile(readFileSync(path, "utf8"));
        fileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, rows: fileRows });
      } catch {
        continue;
      }
    }

    for (const row of fileRows) {
      if (row.timestampMs < fromMs) continue;
      if (row.dedupKey) {
        if (seen.has(row.dedupKey)) continue;
        seen.add(row.dedupKey);
      }
      rows.push(row);
    }
  }

  return rows;
}
