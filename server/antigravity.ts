import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PROVIDER_META, type ProviderCard, type StatTile } from "../shared/usage";
import { formatCompactNumber, type UsageEventRow } from "./types";

const CACHE_TTL_MS = 30 * 1000;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const CLIENT_DIRS = [
  { id: "app", label: "Antigravity App", dir: "antigravity" },
  { id: "cli", label: "Antigravity CLI", dir: "antigravity-cli" },
  { id: "acp", label: "Antigravity ACP", dir: "antigravity-acp" },
] as const;

interface ProtoField {
  field: number;
  varint: number | null;
  bytes: Uint8Array | null;
}

interface AntigravityStep {
  timestampMs: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

let cachedCard: { fetchedAtMs: number; card: ProviderCard | null } | null = null;
const dbCache = new Map<string, { mtimeMs: number; size: number; steps: AntigravityStep[] }>();

function* protoFields(bytes: Uint8Array): Generator<ProtoField> {
  let at = 0;
  while (at < bytes.length) {
    let key = 0;
    let shift = 0;
    let byte = 0x80;
    while (at < bytes.length && (byte & 0x80) !== 0) {
      byte = bytes[at++] as number;
      key |= (byte & 0x7f) << shift;
      shift += 7;
    }
    const field = key >>> 3;
    const wire = key & 7;
    if (field === 0) return;
    if (wire === 0) {
      let value = 0;
      let scale = 1;
      byte = 0x80;
      while (at < bytes.length && (byte & 0x80) !== 0) {
        byte = bytes[at++] as number;
        value += (byte & 0x7f) * scale;
        scale *= 128;
      }
      yield { field, varint: value, bytes: null };
    } else if (wire === 2) {
      let length = 0;
      let scale = 1;
      byte = 0x80;
      while (at < bytes.length && (byte & 0x80) !== 0) {
        byte = bytes[at++] as number;
        length += (byte & 0x7f) * scale;
        scale *= 128;
      }
      if (at + length > bytes.length) return;
      yield { field, varint: null, bytes: bytes.subarray(at, at + length) };
      at += length;
    } else if (wire === 1) {
      at += 8;
    } else if (wire === 5) {
      at += 4;
    } else {
      return;
    }
  }
}

function varintAt(bytes: Uint8Array, target: number): number | null {
  for (const entry of protoFields(bytes)) {
    if (entry.field === target && entry.varint !== null) return entry.varint;
  }
  return null;
}

function decodeStepUsage(bytes: Uint8Array): AntigravityStep | null {
  let timestampMs: number | null = null;
  let usage: Uint8Array | null = null;
  for (const entry of protoFields(bytes)) {
    if (entry.bytes === null) continue;
    if (entry.field === 1) {
      const sec = varintAt(entry.bytes, 1);
      if (sec !== null && sec >= 1_600_000_000 && sec <= 2_000_000_000) {
        timestampMs = sec * 1000;
      }
    } else if (entry.field === 9) {
      usage = entry.bytes;
    }
  }
  if (timestampMs === null || usage === null) return null;
  const outputTokens = varintAt(usage, 3) ?? 0;
  const part9 = varintAt(usage, 9);
  const part10 = varintAt(usage, 10);
  if ((part9 !== null || part10 !== null) && (part9 ?? 0) + (part10 ?? 0) !== outputTokens) {
    return null;
  }
  return {
    timestampMs,
    uncachedInputTokens: varintAt(usage, 2) ?? 0,
    cachedInputTokens: varintAt(usage, 5) ?? 0,
    outputTokens,
  };
}

function readDbSteps(fullPath: string, mtimeMs: number, size: number): AntigravityStep[] {
  const cached = dbCache.get(fullPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.steps;
  }

  const steps: AntigravityStep[] = [];
  const db = new DatabaseSync(fullPath, { readOnly: true });
  try {
    const stmt = db.prepare(
      "select metadata from steps where metadata is not null order by idx desc",
    );
    for (const row of stmt.all()) {
      const blob = row.metadata;
      if (!(blob instanceof Uint8Array)) continue;
      const decoded = decodeStepUsage(blob);
      if (decoded) steps.push(decoded);
    }
  } finally {
    db.close();
  }

  dbCache.set(fullPath, { mtimeMs, size, steps });
  return steps;
}

/**
 * Pure local SQLite step reader for Antigravity App / CLI / ACP.
 * Zero Keychain reads, zero binary OAuth secret scanning, zero network calls.
 */
function readLocalClientSteps(fromMs: number): Array<{ label: string; steps: AntigravityStep[] }> {
  const results: Array<{ label: string; steps: AntigravityStep[] }> = [];
  for (const client of CLIENT_DIRS) {
    const dir = join(homedir(), ".gemini", client.dir, "conversations");
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".db"));
    } catch {
      continue;
    }

    const steps: AntigravityStep[] = [];
    for (const file of files) {
      const fullPath = join(dir, file);
      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.mtimeMs < fromMs) continue;

      try {
        for (const step of readDbSteps(fullPath, stat.mtimeMs, stat.size)) {
          if (step.timestampMs < fromMs) break;
          steps.push(step);
        }
      } catch {
        continue;
      }
    }

    if (steps.length > 0) {
      results.push({ label: client.label, steps });
    }
  }
  return results;
}

function hasAnyAntigravityDir(): boolean {
  return CLIENT_DIRS.some((client) =>
    existsSync(join(homedir(), ".gemini", client.dir, "conversations")),
  );
}

export function scanAntigravityHistory(fromMs: number): UsageEventRow[] {
  const rows: UsageEventRow[] = [];
  for (const client of readLocalClientSteps(fromMs)) {
    for (let i = 0; i < client.steps.length; i += 1) {
      const step = client.steps[i]!;
      rows.push({
        providerId: "antigravity",
        model: client.label,
        timestampMs: step.timestampMs,
        dedupKey: null,
        inputTokens: step.uncachedInputTokens,
        outputTokens: step.outputTokens,
        cachedTokens: step.cachedInputTokens,
        costUsd: null,
      });
    }
  }
  return rows;
}

export async function fetchAntigravityCard(force = false): Promise<ProviderCard | null> {
  if (!force && cachedCard && Date.now() - cachedCard.fetchedAtMs < CACHE_TTL_MS) {
    return cachedCard.card;
  }

  const now = new Date();
  const nowMs = now.getTime();
  const startOfDayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const fiveHoursAgoMs = nowMs - FIVE_HOURS_MS;
  const sevenDaysAgoMs = nowMs - SEVEN_DAYS_MS;

  const clientData = readLocalClientSteps(Math.min(startOfDayMs, sevenDaysAgoMs));
  if (clientData.length === 0 && !hasAnyAntigravityDir()) {
    cachedCard = { fetchedAtMs: nowMs, card: null };
    return null;
  }

  let req5h = 0;
  let tok5h = 0;
  let reqToday = 0;
  let tokToday = 0;
  let req7d = 0;
  let tok7d = 0;

  for (const client of clientData) {
    for (const step of client.steps) {
      const total = step.uncachedInputTokens + step.cachedInputTokens + step.outputTokens;
      if (step.timestampMs >= fiveHoursAgoMs) {
        req5h += 1;
        tok5h += total;
      }
      if (step.timestampMs >= startOfDayMs) {
        reqToday += 1;
        tokToday += total;
      }
      if (step.timestampMs >= sevenDaysAgoMs) {
        req7d += 1;
        tok7d += total;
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
      subtext: `${formatCompactNumber(tok7d)} tokens`,
    },
  ];

  const card: ProviderCard = {
    id: "antigravity",
    name: PROVIDER_META.antigravity.label,
    accentColor: PROVIDER_META.antigravity.color,
    planLabel: "Local Logs",
    status: "ok",
    error: null,
    heroValue: formatCompactNumber(tokToday),
    heroSubtext: `tokens today · ${reqToday} reqs`,
    bars: [],
    stats,
    updatedAt: now.toISOString(),
  };

  cachedCard = { fetchedAtMs: nowMs, card };
  return card;
}
