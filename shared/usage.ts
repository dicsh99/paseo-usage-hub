import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const UsageHistoryRangeSchema = z.enum(["24h", "7d", "30d"]);
export type UsageHistoryRange = z.infer<typeof UsageHistoryRangeSchema>;

export const QuotaBarSchema = z.object({
  id: z.string(),
  label: z.string(),
  group: z.string().nullable(),
  percent: z.number().nullable(),
  usedText: z.string().nullable(),
  limitText: z.string().nullable(),
  remainingText: z.string().nullable(),
  resetsAt: z.string().nullable(),
  tone: z.enum(["normal", "warning", "danger", "muted"]),
});
export type QuotaBar = z.infer<typeof QuotaBarSchema>;

export const StatTileSchema = z.object({
  label: z.string(),
  value: z.string(),
  subtext: z.string().nullable(),
});
export type StatTile = z.infer<typeof StatTileSchema>;

export const ProviderCardSchema = z.object({
  id: z.enum(["cursor", "antigravity", "codex", "claude"]),
  name: z.string(),
  accentColor: z.string(),
  planLabel: z.string().nullable(),
  status: z.enum(["ok", "error"]),
  error: z.string().nullable(),
  heroValue: z.string().nullable(),
  heroSubtext: z.string().nullable(),
  bars: z.array(QuotaBarSchema),
  stats: z.array(StatTileSchema),
  updatedAt: z.string(),
});
export type ProviderCard = z.infer<typeof ProviderCardSchema>;

export const UsageOverviewSchema = z.object({
  fetchedAt: z.string(),
  providers: z.array(ProviderCardSchema),
});
export type UsageOverview = z.infer<typeof UsageOverviewSchema>;

export const TokenMetricsSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedTokens: z.number(),
  workTokens: z.number(),
  totalTokens: z.number(),
  requests: z.number(),
  costUsd: z.number().nullable(),
});
export type TokenMetrics = z.infer<typeof TokenMetricsSchema>;

export const HistoryModelSeriesSchema = z.object({
  key: z.string(),
  label: z.string(),
  providerId: z.string(),
  metrics: TokenMetricsSchema,
});
export type HistoryModelSeries = z.infer<typeof HistoryModelSeriesSchema>;

export const HistoryProviderSeriesSchema = z.object({
  id: z.string(),
  label: z.string(),
  color: z.string(),
  metrics: TokenMetricsSchema,
  models: z.array(HistoryModelSeriesSchema),
});
export type HistoryProviderSeries = z.infer<typeof HistoryProviderSeriesSchema>;

export const HistoryBucketSchema = z.object({
  start: z.string(),
  end: z.string(),
  totals: TokenMetricsSchema,
  byProvider: z.record(z.string(), TokenMetricsSchema),
});
export type HistoryBucket = z.infer<typeof HistoryBucketSchema>;

export const UsageHistorySchema = z.object({
  range: UsageHistoryRangeSchema,
  from: z.string(),
  to: z.string(),
  bucketMs: z.number(),
  fetchedAt: z.string(),
  totals: TokenMetricsSchema,
  providers: z.array(HistoryProviderSeriesSchema),
  buckets: z.array(HistoryBucketSchema),
});
export type UsageHistory = z.infer<typeof UsageHistorySchema>;

export const getOverviewRpc = defineRpc({
  name: "usage.overview",
  input: z.object({
    force: z.boolean().optional(),
  }),
  output: UsageOverviewSchema,
});

export const getHistoryRpc = defineRpc({
  name: "usage.history",
  input: z.object({
    range: UsageHistoryRangeSchema,
    force: z.boolean().optional(),
  }),
  output: UsageHistorySchema,
});

export const PROVIDER_META: Record<string, { label: string; color: string }> = {
  cursor: { label: "Cursor", color: "#8B5CF6" },
  antigravity: { label: "Antigravity", color: "#84CC16" },
  codex: { label: "Codex", color: "#10B981" },
  claude: { label: "Claude Code", color: "#F59E0B" },
};
