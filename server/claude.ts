import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROVIDER_META, type ProviderCard, type QuotaBar, type StatTile } from "../shared/usage";
import { formatCompactNumber, formatUsd, toneForPercent, type UsageEventRow } from "./types";

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 30 * 1000;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

interface ClaudeStatuslineUsage {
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

let cachedCard: { fetchedAtMs: number; card: ProviderCard | null } | null = null;
const fileCache = new Map<string, { mtimeMs: number; size: number; rows: UsageEventRow[] }>();

/**
 * Optional passive local file written by Claude Code's native statusline hook.
 * Pure local read only — never reads Keychain/.credentials.json and never calls Anthropic APIs.
 */
function readStatuslineFile(): ClaudeStatuslineUsage | null {
  const candidates = [
    process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, "paseo-rate-limits.json") : null,
    join(homedir(), ".claude", "paseo-rate-limits.json"),
  ].filter((p): p is string => p !== null);

  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const stat = statSync(path);
      if (Date.now() - stat.mtimeMs > 12 * 60 * 60 * 1000) continue;
      return JSON.parse(readFileSync(path, "utf8")) as ClaudeStatuslineUsage;
    } catch {
      continue;
    }
  }
  return null;
}

function buildStatuslineBars(data: ClaudeStatuslineUsage): {
  bars: QuotaBar[];
  extraStats: StatTile[];
  sessionPct: number | null;
  weeklyPct: number | null;
} {
  const bars: QuotaBar[] = [];
  const extraStats: StatTile[] = [];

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
    extraStats.push({
      label: "Extra usage",
      value: formatUsd(extraMinor / 100),
      subtext: "overage spend",
    });
  }

  return { bars, extraStats, sessionPct, weeklyPct };
}

function hasAnyClaudeProjectsDir(): boolean {
  const roots = [
    process.env.CLAUDE_CONFIG_DIR?.trim(),
    join(homedir(), ".claude"),
    join(homedir(), ".config", "claude"),
  ].filter((p): p is string => Boolean(p));

  return roots.some((root) => existsSync(join(root, "projects")));
}

export async function fetchClaudeCard(force = false): Promise<ProviderCard | null> {
  if (!force && cachedCard && Date.now() - cachedCard.fetchedAtMs < CACHE_TTL_MS) {
    return cachedCard.card;
  }

  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const startOfDayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const fiveHoursAgoMs = nowMs - FIVE_HOURS_MS;
  const sevenDaysAgoMs = nowMs - SEVEN_DAYS_MS;

  const statusline = readStatuslineFile();
  const rows = scanClaudeHistory(Math.min(startOfDayMs, sevenDaysAgoMs));

  if (!statusline && rows.length === 0 && !hasAnyClaudeProjectsDir()) {
    cachedCard = { fetchedAtMs: nowMs, card: null };
    return null;
  }

  let req5h = 0;
  let tok5h = 0;
  let reqToday = 0;
  let tokToday = 0;
  let req7d = 0;
  let tok7d = 0;
  let cost7d = 0;
  let hasCost7d = false;

  for (const row of rows) {
    const total = row.inputTokens + row.outputTokens + row.cachedTokens;
    if (row.timestampMs >= fiveHoursAgoMs) {
      req5h += 1;
      tok5h += total;
    }
    if (row.timestampMs >= startOfDayMs) {
      reqToday += 1;
      tokToday += total;
    }
    if (row.timestampMs >= sevenDaysAgoMs) {
      req7d += 1;
      tok7d += total;
      if (row.costUsd !== null && Number.isFinite(row.costUsd)) {
        cost7d += row.costUsd;
        hasCost7d = true;
      }
    }
  }

  const stats: StatTile[] = [
    {
      label: "Last 5h",
      value: `${formatCompactNumber(req5h)} reqs`,
      subtext: `${formatCompactNumber(tok5h)} tokens`,
    },
    {
      label: "Today",
      value: `${formatCompactNumber(reqToday)} reqs`,
      subtext: `${formatCompactNumber(tokToday)} tokens`,
    },
    {
      label: "Last 7d",
      value: `${formatCompactNumber(req7d)} reqs`,
      subtext: hasCost7d
        ? `${formatCompactNumber(tok7d)} tokens · ${formatUsd(cost7d)}`
        : `${formatCompactNumber(tok7d)} tokens`,
    },
  ];

  let bars: QuotaBar[] = [];
  let heroValue = formatCompactNumber(tokToday);
  let heroSubtext = `tokens today · ${reqToday} reqs`;
  let planLabel = "Local Logs";

  if (statusline) {
    const parsed = buildStatuslineBars(statusline);
    bars = parsed.bars;
    stats.push(...parsed.extraStats);
    if (parsed.sessionPct !== null) {
      heroValue = `${Math.round(parsed.sessionPct)}%`;
      heroSubtext = "session window used";
      planLabel = "Local Statusline";
    } else if (parsed.weeklyPct !== null) {
      heroValue = `${Math.round(parsed.weeklyPct)}%`;
      heroSubtext = "weekly window used";
      planLabel = "Local Statusline";
    }
  }

  const card: ProviderCard = {
    id: "claude",
    name: PROVIDER_META.claude.label,
    accentColor: PROVIDER_META.claude.color,
    planLabel,
    status: "ok",
    error: null,
    heroValue,
    heroSubtext,
    bars,
    stats,
    updatedAt: nowIso,
  };

  cachedCard = { fetchedAtMs: nowMs, card };
  return card;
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
