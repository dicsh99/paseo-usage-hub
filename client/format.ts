import type { TokenMetrics, UsageHistoryRange } from "../shared/usage";

export type HistoryMetric = "work" | "total" | "cached" | "cost";

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  return Math.round(n).toLocaleString("en-US");
}

export function formatTokensCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(Math.round(n));
}

export function formatUsd(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "—";
  if (n >= 1000) {
    return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  if (n > 0) return `$${n.toFixed(4)}`;
  return "$0.00";
}

export function metricValue(metrics: TokenMetrics, metric: HistoryMetric): number {
  switch (metric) {
    case "work":
      return metrics.workTokens;
    case "total":
      return metrics.totalTokens;
    case "cached":
      return metrics.cachedTokens;
    case "cost":
      return metrics.costUsd ?? 0;
  }
}

export function formatMetric(value: number, metric: HistoryMetric, nullable = false): string {
  if (metric === "cost") {
    if (nullable && value === 0) return "—";
    return formatUsd(value);
  }
  return formatTokens(value);
}

export function formatMetricCompact(value: number, metric: HistoryMetric): string {
  if (metric === "cost") return formatUsd(value);
  return formatTokensCompact(value);
}

export function formatResetLabel(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const now = Date.now();
  const diffMs = date.getTime() - now;
  if (diffMs > 0 && diffMs < 24 * 60 * 60 * 1000) {
    const hours = Math.floor(diffMs / (60 * 60 * 1000));
    const mins = Math.floor((diffMs % (60 * 60 * 1000)) / (60 * 1000));
    if (hours > 0) return `Resets in ${hours}h ${mins}m`;
    return `Resets in ${Math.max(1, mins)}m`;
  }
  const month = date.toLocaleString("en-US", { month: "short" });
  const day = date.getDate();
  return `Resets ${month} ${day}`;
}

export function formatUpdatedAgo(iso: string | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 15) return "Updated just now";
  if (diffSec < 60) return `Updated ${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `Updated ${mins}m ago`;
  return `Updated ${Math.floor(mins / 60)}h ago`;
}

export function formatBucketAxisLabel(iso: string, range: UsageHistoryRange): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (range === "24h") {
    const h = String(date.getHours()).padStart(2, "0");
    return `${h}:00`;
  }
  const month = date.toLocaleString("en-US", { month: "short" });
  const day = date.getDate();
  return `${month} ${day}`;
}

export function formatBucketTooltip(startIso: string, endIso: string, range: UsageHistoryRange): string {
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (Number.isNaN(start.getTime())) return "";
  const month = start.toLocaleString("en-US", { month: "short" });
  const day = start.getDate();
  if (range === "30d") {
    return `${month} ${day}`;
  }
  const sh = String(start.getHours()).padStart(2, "0");
  const eh = String(end.getHours()).padStart(2, "0");
  return `${month} ${day} · ${sh}:00–${eh}:00`;
}
