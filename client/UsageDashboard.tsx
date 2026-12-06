import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  getHistoryRpc,
  getOverviewRpc,
  type HistoryModelSeries,
  type HistoryProviderSeries,
  type UsageHistoryRange,
} from "../shared/usage";
import {
  formatMetric,
  formatTokens,
  formatUpdatedAgo,
  formatUsd,
  type HistoryMetric,
  metricValue,
} from "./format";
import { HistoryChart } from "./HistoryChart";
import { QuotaCard } from "./QuotaCard";

const RANGES: readonly { id: UsageHistoryRange; label: string }[] = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
];

const METRICS: readonly { id: HistoryMetric; label: string }[] = [
  { id: "work", label: "Work" },
  { id: "total", label: "Total" },
  { id: "cached", label: "Cached" },
  { id: "cost", label: "Cost" },
];

function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  theme,
}: {
  options: readonly { id: T; label: string }[];
  value: T;
  onChange: (next: T) => void;
  theme: PluginScreenProps["theme"];
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        padding: 3,
        gap: 2,
      }}
    >
      {options.map((opt) => {
        const active = opt.id === value;
        return (
          <Pressable
            key={opt.id}
            accessibilityRole="button"
            onPress={() => onChange(opt.id)}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 7,
              backgroundColor: active ? theme.colors.surface2 : "transparent",
            }}
          >
            <Text
              style={{
                color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 12,
                fontWeight: active ? "600" : "500",
              }}
            >
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function SummaryTile({
  label,
  value,
  subtext,
  theme,
  compact,
}: {
  label: string;
  value: string;
  subtext: string;
  theme: PluginScreenProps["theme"];
  compact: boolean;
}) {
  return (
    <View
      style={{
        flexGrow: 1,
        flexBasis: compact ? "46%" : 160,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 12,
        paddingHorizontal: 14,
        paddingVertical: 12,
        gap: 4,
      }}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "500" }}>
        {label}
      </Text>
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: 20,
          fontWeight: "700",
          letterSpacing: -0.4,
          fontVariant: ["tabular-nums"],
        }}
      >
        {value}
      </Text>
      <Text
        numberOfLines={1}
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontVariant: ["tabular-nums"],
        }}
      >
        {subtext}
      </Text>
    </View>
  );
}

export function UsageDashboard({ theme, host, layout }: PluginScreenProps) {
  const [range, setRange] = useState<UsageHistoryRange>("7d");
  const [metric, setMetric] = useState<HistoryMetric>("work");
  const [groupBy, setGroupBy] = useState<"provider" | "model">("provider");
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({});
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);

  const queryClient = useQueryClient();
  const fetchOverview = useRpc(getOverviewRpc);
  const fetchHistory = useRpc(getHistoryRpc);

  const overviewQuery = useQuery({
    queryKey: ["usage-hub", "overview", host.id],
    queryFn: () => fetchOverview({ force: false }),
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });

  const historyQuery = useQuery({
    queryKey: ["usage-hub", "history", host.id, range],
    queryFn: () => fetchHistory({ range, force: false }),
    staleTime: 60_000,
  });

  const handleRefresh = async () => {
    setIsManualRefreshing(true);
    try {
      const [overview, history] = await Promise.all([
        fetchOverview({ force: true }),
        fetchHistory({ range, force: true }),
      ]);
      queryClient.setQueryData(["usage-hub", "overview", host.id], overview);
      queryClient.setQueryData(["usage-hub", "history", host.id, range], history);
    } finally {
      setIsManualRefreshing(false);
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedProviders((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const providers = historyQuery.data?.providers ?? [];

  const sortedProviders = useMemo(() => {
    const list = selectedProvider
      ? providers.filter((p) => p.id === selectedProvider)
      : providers;
    return [...list].sort(
      (a, b) => metricValue(b.metrics, metric) - metricValue(a.metrics, metric),
    );
  }, [providers, selectedProvider, metric]);

  const flatModels = useMemo(() => {
    const rows: Array<HistoryModelSeries & { providerLabel: string; color: string }> = [];
    for (const p of sortedProviders) {
      for (const m of p.models) {
        rows.push({ ...m, providerLabel: p.label, color: p.color });
      }
    }
    return rows.sort((a, b) => metricValue(b.metrics, metric) - metricValue(a.metrics, metric));
  }, [sortedProviders, metric]);

  const totalMetricValue = useMemo(() => {
    return sortedProviders.reduce((sum, p) => sum + metricValue(p.metrics, metric), 0);
  }, [sortedProviders, metric]);

  const filteredSummary = useMemo(() => {
    let input = 0;
    let output = 0;
    let cached = 0;
    let requests = 0;
    let cost = 0;
    let hasCost = false;
    for (const p of sortedProviders) {
      input += p.metrics.inputTokens;
      output += p.metrics.outputTokens;
      cached += p.metrics.cachedTokens;
      requests += p.metrics.requests;
      if (p.metrics.costUsd !== null) {
        cost += p.metrics.costUsd;
        hasCost = true;
      }
    }
    const work = input + output;
    const total = work + cached;
    const cacheRatio = total > 0 ? ((cached / total) * 100).toFixed(1) : "0.0";
    return { input, output, cached, work, total, requests, cost: hasCost ? cost : null, cacheRatio };
  }, [sortedProviders]);

  const updatedLabel = formatUpdatedAgo(
    overviewQuery.data?.fetchedAt ?? historyQuery.data?.fetchedAt,
  );
  const busy = isManualRefreshing || overviewQuery.isFetching || historyQuery.isFetching;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 16 : 24,
        gap: 24,
        maxWidth: 1180,
        width: "100%",
        alignSelf: "center",
      }}
    >
      {/* Page Header */}
      <View
        style={{
          flexDirection: layout.compact ? "column" : "row",
          alignItems: layout.compact ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: layout.compact ? 22 : 24,
              fontWeight: "700",
              letterSpacing: -0.5,
            }}
          >
            Usage
          </Text>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 999,
              paddingHorizontal: 10,
              paddingVertical: 4,
            }}
          >
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 999,
                backgroundColor: theme.colors.statusSuccess,
              }}
            />
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
                fontWeight: "500",
              }}
            >
              {host.label}
            </Text>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          {updatedLabel.length > 0 && (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {updatedLabel}
            </Text>
          )}
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={handleRefresh}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 9,
              paddingHorizontal: 11,
              paddingVertical: 6,
              opacity: busy ? 0.55 : 1,
            }}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 12,
                fontWeight: "500",
              }}
            >
              {busy ? "Refreshing…" : "Refresh"}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Section 1: Live Quotas */}
      <View style={{ gap: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              fontWeight: "600",
              textTransform: "uppercase",
              letterSpacing: 0.6,
            }}
          >
            Live Quotas
          </Text>
        </View>

        {overviewQuery.isLoading ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
            {[0, 1, 2].map((i) => (
              <View
                key={i}
                style={{
                  flexGrow: 1,
                  flexBasis: layout.compact ? "100%" : 280,
                  height: 180,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: 14,
                  padding: 16,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  Loading quotas…
                </Text>
              </View>
            ))}
          </View>
        ) : overviewQuery.data && overviewQuery.data.providers.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
            {overviewQuery.data.providers.map((card) => (
              <QuotaCard key={card.id} card={card} theme={theme} compact={layout.compact} />
            ))}
          </View>
        ) : (
          <View
            style={{
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 14,
              padding: 20,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              No signed-in provider credentials detected on {host.label}.
            </Text>
          </View>
        )}
      </View>

      {/* Section 2: Activity & History */}
      <View style={{ gap: 14 }}>
        <View
          style={{
            flexDirection: layout.compact ? "column" : "row",
            alignItems: layout.compact ? "flex-start" : "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              fontWeight: "600",
              textTransform: "uppercase",
              letterSpacing: 0.6,
            }}
          >
            Activity & History
          </Text>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <SegmentedControl
              options={METRICS}
              value={metric}
              onChange={setMetric}
              theme={theme}
            />
            <SegmentedControl
              options={RANGES}
              value={range}
              onChange={setRange}
              theme={theme}
            />
          </View>
        </View>

        {/* Summary KPI Strip */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <SummaryTile
            label={
              metric === "work"
                ? "Work Tokens"
                : metric === "total"
                  ? "Total Tokens"
                  : metric === "cached"
                    ? "Cache Reads"
                    : "Tracked Cost"
            }
            value={
              metric === "cost"
                ? formatUsd(filteredSummary.cost)
                : formatTokens(
                    metric === "work"
                      ? filteredSummary.work
                      : metric === "total"
                        ? filteredSummary.total
                        : filteredSummary.cached,
                  )
            }
            subtext={`Last ${range}${selectedProvider ? " · filtered" : ""}`}
            theme={theme}
            compact={layout.compact}
          />
          <SummaryTile
            label="Input / Output"
            value={formatTokens(filteredSummary.work)}
            subtext={`${formatTokens(filteredSummary.input)} in · ${formatTokens(filteredSummary.output)} out`}
            theme={theme}
            compact={layout.compact}
          />
          <SummaryTile
            label="Cache Reads"
            value={formatTokens(filteredSummary.cached)}
            subtext={`${filteredSummary.cacheRatio}% of total tokens`}
            theme={theme}
            compact={layout.compact}
          />
          <SummaryTile
            label="Requests"
            value={filteredSummary.requests.toLocaleString("en-US")}
            subtext={
              filteredSummary.cost !== null
                ? `${formatUsd(filteredSummary.cost)} tracked cost`
                : `${sortedProviders.length} active provider${sortedProviders.length === 1 ? "" : "s"}`
            }
            theme={theme}
            compact={layout.compact}
          />
        </View>

        {/* Stacked Chart */}
        <HistoryChart
          buckets={historyQuery.data?.buckets ?? []}
          providers={providers}
          range={range}
          metric={metric}
          selectedProvider={selectedProvider}
          onSelectProvider={setSelectedProvider}
          theme={theme}
          compact={layout.compact}
        />

        {/* Breakdown Table */}
        <View
          style={{
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 14,
            overflow: "hidden",
          }}
        >
          {/* Table Header */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 16,
              paddingVertical: 12,
              borderBottomWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
              Breakdown
            </Text>
            <SegmentedControl
              options={[
                { id: "provider", label: "By Provider" },
                { id: "model", label: "By Model" },
              ]}
              value={groupBy}
              onChange={setGroupBy}
              theme={theme}
            />
          </View>

          {groupBy === "provider" ? (
            sortedProviders.length === 0 ? (
              <View style={{ padding: 20 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                  No usage events recorded in the last {range}.
                </Text>
              </View>
            ) : (
              sortedProviders.map((provider: HistoryProviderSeries, pIdx: number) => {
                const val = metricValue(provider.metrics, metric);
                const share = totalMetricValue > 0 ? (val / totalMetricValue) * 100 : 0;
                const expanded = Boolean(expandedProviders[provider.id]);

                return (
                  <View
                    key={provider.id}
                    style={{
                      borderTopWidth: pIdx === 0 ? 0 : 1,
                      borderColor: theme.colors.border,
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => toggleExpand(provider.id)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        paddingHorizontal: 16,
                        paddingVertical: 12,
                        gap: 10,
                      }}
                    >
                      <Icon
                        name={expanded ? "ChevronDown" : "ChevronRight"}
                        size={14}
                        color={theme.colors.foregroundMuted}
                      />
                      <View
                        style={{
                          width: 9,
                          height: 9,
                          borderRadius: 999,
                          backgroundColor: provider.color,
                        }}
                      />
                      <View style={{ flex: 1, gap: 4 }}>
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Text
                              style={{
                                color: theme.colors.foreground,
                                fontSize: 13,
                                fontWeight: "600",
                              }}
                            >
                              {provider.label}
                            </Text>
                            <Text
                              style={{
                                color: theme.colors.foregroundMuted,
                                fontSize: 11,
                                fontVariant: ["tabular-nums"],
                              }}
                            >
                              {provider.metrics.requests.toLocaleString("en-US")} reqs
                            </Text>
                          </View>

                          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                            {metric !== "cost" && provider.metrics.costUsd !== null && (
                              <Text
                                style={{
                                  color: theme.colors.foregroundMuted,
                                  fontSize: 12,
                                  fontVariant: ["tabular-nums"],
                                }}
                              >
                                {formatUsd(provider.metrics.costUsd)}
                              </Text>
                            )}
                            <Text
                              style={{
                                color: theme.colors.foreground,
                                fontSize: 13,
                                fontWeight: "600",
                                fontVariant: ["tabular-nums"],
                                minWidth: 64,
                                textAlign: "right",
                              }}
                            >
                              {formatMetric(val, metric, true)}
                            </Text>
                            <Text
                              style={{
                                color: theme.colors.foregroundMuted,
                                fontSize: 11,
                                fontVariant: ["tabular-nums"],
                                width: 42,
                                textAlign: "right",
                              }}
                            >
                              {share.toFixed(1)}%
                            </Text>
                          </View>
                        </View>

                        {/* Share bar */}
                        <View
                          style={{
                            height: 4,
                            borderRadius: 999,
                            backgroundColor: theme.colors.surface2,
                            overflow: "hidden",
                          }}
                        >
                          <View
                            style={{
                              height: "100%",
                              width: `${Math.max(share > 0 ? 1 : 0, Math.min(100, share))}%`,
                              backgroundColor: provider.color,
                              borderRadius: 999,
                            }}
                          />
                        </View>
                      </View>
                    </Pressable>

                    {/* Expanded Models */}
                    {expanded &&
                      [...provider.models]
                        .sort((a, b) => metricValue(b.metrics, metric) - metricValue(a.metrics, metric))
                        .map((model) => {
                          const mVal = metricValue(model.metrics, metric);
                          const mShare = val > 0 ? (mVal / val) * 100 : 0;
                          return (
                            <View
                              key={model.key}
                              style={{
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                paddingLeft: 46,
                                paddingRight: 16,
                                paddingVertical: 8,
                                backgroundColor: theme.colors.surface2,
                                borderTopWidth: 1,
                                borderColor: theme.colors.border,
                                gap: 10,
                              }}
                            >
                              <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}>
                                <Text
                                  numberOfLines={1}
                                  style={{
                                    color: theme.colors.foreground,
                                    fontSize: 12,
                                    flexShrink: 1,
                                  }}
                                >
                                  {model.label}
                                </Text>
                                <Text
                                  style={{
                                    color: theme.colors.foregroundMuted,
                                    fontSize: 11,
                                    fontVariant: ["tabular-nums"],
                                  }}
                                >
                                  {model.metrics.requests} reqs
                                </Text>
                              </View>
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                                {metric !== "cost" && model.metrics.costUsd !== null && (
                                  <Text
                                    style={{
                                      color: theme.colors.foregroundMuted,
                                      fontSize: 11,
                                      fontVariant: ["tabular-nums"],
                                    }}
                                  >
                                    {formatUsd(model.metrics.costUsd)}
                                  </Text>
                                )}
                                <Text
                                  style={{
                                    color: theme.colors.foreground,
                                    fontSize: 12,
                                    fontWeight: "500",
                                    fontVariant: ["tabular-nums"],
                                    minWidth: 64,
                                    textAlign: "right",
                                  }}
                                >
                                  {formatMetric(mVal, metric, true)}
                                </Text>
                                <Text
                                  style={{
                                    color: theme.colors.foregroundMuted,
                                    fontSize: 11,
                                    fontVariant: ["tabular-nums"],
                                    width: 42,
                                    textAlign: "right",
                                  }}
                                >
                                  {mShare.toFixed(1)}%
                                </Text>
                              </View>
                            </View>
                          );
                        })}
                  </View>
                );
              })
            )
          ) : flatModels.length === 0 ? (
            <View style={{ padding: 20 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                No models recorded in the last {range}.
              </Text>
            </View>
          ) : (
            flatModels.map((model, idx) => {
              const val = metricValue(model.metrics, metric);
              const share = totalMetricValue > 0 ? (val / totalMetricValue) * 100 : 0;
              return (
                <View
                  key={model.key}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    paddingHorizontal: 16,
                    paddingVertical: 10,
                    borderTopWidth: idx === 0 ? 0 : 1,
                    borderColor: theme.colors.border,
                    gap: 10,
                  }}
                >
                  <View
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 999,
                      backgroundColor: model.color,
                    }}
                  />
                  <View style={{ flex: 1, gap: 4 }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            color: theme.colors.foreground,
                            fontSize: 13,
                            fontWeight: "500",
                            flexShrink: 1,
                          }}
                        >
                          {model.label}
                        </Text>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                          · {model.providerLabel}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                        {metric !== "cost" && model.metrics.costUsd !== null && (
                          <Text
                            style={{
                              color: theme.colors.foregroundMuted,
                              fontSize: 12,
                              fontVariant: ["tabular-nums"],
                            }}
                          >
                            {formatUsd(model.metrics.costUsd)}
                          </Text>
                        )}
                        <Text
                          style={{
                            color: theme.colors.foreground,
                            fontSize: 13,
                            fontWeight: "600",
                            fontVariant: ["tabular-nums"],
                            minWidth: 64,
                            textAlign: "right",
                          }}
                        >
                          {formatMetric(val, metric, true)}
                        </Text>
                        <Text
                          style={{
                            color: theme.colors.foregroundMuted,
                            fontSize: 11,
                            fontVariant: ["tabular-nums"],
                            width: 42,
                            textAlign: "right",
                          }}
                        >
                          {share.toFixed(1)}%
                        </Text>
                      </View>
                    </View>
                    <View
                      style={{
                        height: 3,
                        borderRadius: 999,
                        backgroundColor: theme.colors.surface2,
                        overflow: "hidden",
                      }}
                    >
                      <View
                        style={{
                          height: "100%",
                          width: `${Math.max(share > 0 ? 1 : 0, Math.min(100, share))}%`,
                          backgroundColor: model.color,
                          borderRadius: 999,
                        }}
                      />
                    </View>
                  </View>
                </View>
              );
            })
          )}
        </View>
      </View>
    </ScrollView>
  );
}
