import {
  PROVIDER_META,
  type HistoryBucket,
  type HistoryModelSeries,
  type HistoryProviderSeries,
  type TokenMetrics,
  type UsageHistory,
  type UsageHistoryRange,
} from "../shared/usage";
import { scanAntigravityHistory } from "./antigravity";
import { scanClaudeHistory } from "./claude";
import { scanCodexHistory } from "./codex";
import { fetchCursorHistory } from "./cursor";
import type { UsageEventRow } from "./types";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const RANGE_SPEC: Record<UsageHistoryRange, { windowMs: number; bucketMs: number }> = {
  "24h": { windowMs: 24 * HOUR_MS, bucketMs: HOUR_MS },
  "7d": { windowMs: 7 * DAY_MS, bucketMs: 6 * HOUR_MS },
  "30d": { windowMs: 30 * DAY_MS, bucketMs: DAY_MS },
};

interface MutableMetrics {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  requests: number;
  costUsd: number;
  hasAnyCost: boolean;
}

function emptyMutable(): MutableMetrics {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    requests: 0,
    costUsd: 0,
    hasAnyCost: false,
  };
}

function addRow(target: MutableMetrics, row: UsageEventRow): void {
  target.inputTokens += row.inputTokens;
  target.outputTokens += row.outputTokens;
  target.cachedTokens += row.cachedTokens;
  target.requests += 1;
  if (row.costUsd !== null && Number.isFinite(row.costUsd)) {
    target.costUsd += row.costUsd;
    target.hasAnyCost = true;
  }
}

function freezeMetrics(m: MutableMetrics): TokenMetrics {
  const workTokens = m.inputTokens + m.outputTokens;
  const totalTokens = workTokens + m.cachedTokens;
  return {
    inputTokens: m.inputTokens,
    outputTokens: m.outputTokens,
    cachedTokens: m.cachedTokens,
    workTokens,
    totalTokens,
    requests: m.requests,
    costUsd: m.hasAnyCost ? Math.round(m.costUsd * 10_000) / 10_000 : null,
  };
}

export async function buildUsageHistory(
  range: UsageHistoryRange,
  force = false,
): Promise<UsageHistory> {
  const spec = RANGE_SPEC[range];
  const toMs = Date.now();
  const fromMs = toMs - spec.windowMs;

  const [cursorRows, agyRows, codexRows, claudeRows] = await Promise.all([
    fetchCursorHistory(fromMs, force),
    Promise.resolve(scanAntigravityHistory(fromMs)),
    Promise.resolve(scanCodexHistory(fromMs)),
    Promise.resolve(scanClaudeHistory(fromMs)),
  ]);

  const allRows = [...cursorRows, ...agyRows, ...codexRows, ...claudeRows].filter(
    (r) => r.timestampMs >= fromMs && r.timestampMs <= toMs,
  );

  const alignedFrom = Math.floor(fromMs / spec.bucketMs) * spec.bucketMs;
  const alignedLast = Math.floor(toMs / spec.bucketMs) * spec.bucketMs;
  const bucketCount = Math.floor((alignedLast - alignedFrom) / spec.bucketMs) + 1;

  const grandTotals = emptyMutable();
  const providerTotals = new Map<string, MutableMetrics>();
  const modelTotals = new Map<string, Map<string, MutableMetrics>>();
  const bucketTotals = Array.from({ length: bucketCount }, () => ({
    totals: emptyMutable(),
    byProvider: new Map<string, MutableMetrics>(),
  }));

  for (const row of allRows) {
    addRow(grandTotals, row);

    let pMetrics = providerTotals.get(row.providerId);
    if (!pMetrics) {
      pMetrics = emptyMutable();
      providerTotals.set(row.providerId, pMetrics);
    }
    addRow(pMetrics, row);

    let pModels = modelTotals.get(row.providerId);
    if (!pModels) {
      pModels = new Map<string, MutableMetrics>();
      modelTotals.set(row.providerId, pModels);
    }
    let mMetrics = pModels.get(row.model);
    if (!mMetrics) {
      mMetrics = emptyMutable();
      pModels.set(row.model, mMetrics);
    }
    addRow(mMetrics, row);

    const idx = Math.floor((row.timestampMs - alignedFrom) / spec.bucketMs);
    if (idx >= 0 && idx < bucketCount) {
      const bucket = bucketTotals[idx]!;
      addRow(bucket.totals, row);
      let bp = bucket.byProvider.get(row.providerId);
      if (!bp) {
        bp = emptyMutable();
        bucket.byProvider.set(row.providerId, bp);
      }
      addRow(bp, row);
    }
  }

  const providers: HistoryProviderSeries[] = [];
  for (const [providerId, metrics] of providerTotals.entries()) {
    const meta = PROVIDER_META[providerId] ?? { label: providerId, color: "#64748B" };
    const pModels = modelTotals.get(providerId) ?? new Map<string, MutableMetrics>();
    const models: HistoryModelSeries[] = [];
    for (const [modelName, mMetrics] of pModels.entries()) {
      models.push({
        key: `${providerId}:${modelName}`,
        label: modelName,
        providerId,
        metrics: freezeMetrics(mMetrics),
      });
    }
    models.sort((a, b) => b.metrics.workTokens - a.metrics.workTokens);

    providers.push({
      id: providerId,
      label: meta.label,
      color: meta.color,
      metrics: freezeMetrics(metrics),
      models,
    });
  }
  providers.sort((a, b) => b.metrics.workTokens - a.metrics.workTokens);

  const buckets: HistoryBucket[] = bucketTotals.map((b, idx) => {
    const startMs = alignedFrom + idx * spec.bucketMs;
    const byProvider: Record<string, TokenMetrics> = {};
    for (const [pid, pm] of b.byProvider.entries()) {
      byProvider[pid] = freezeMetrics(pm);
    }
    return {
      start: new Date(startMs).toISOString(),
      end: new Date(startMs + spec.bucketMs).toISOString(),
      totals: freezeMetrics(b.totals),
      byProvider,
    };
  });

  return {
    range,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    bucketMs: spec.bucketMs,
    fetchedAt: new Date().toISOString(),
    totals: freezeMetrics(grandTotals),
    providers,
    buckets,
  };
}
