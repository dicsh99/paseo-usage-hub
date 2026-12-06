import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { HistoryBucket, HistoryProviderSeries, UsageHistoryRange } from "../shared/usage";
import {
  formatBucketAxisLabel,
  formatBucketTooltip,
  formatMetric,
  formatMetricCompact,
  type HistoryMetric,
  metricValue,
} from "./format";

interface HistoryChartProps {
  buckets: HistoryBucket[];
  providers: HistoryProviderSeries[];
  range: UsageHistoryRange;
  metric: HistoryMetric;
  selectedProvider: string | null;
  onSelectProvider: (providerId: string | null) => void;
  theme: PluginTheme;
  compact: boolean;
}

const CHART_HEIGHT = 176;

export function HistoryChart({
  buckets,
  providers,
  range,
  metric,
  selectedProvider,
  onSelectProvider,
  theme,
  compact,
}: HistoryChartProps) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const visibleProviders = useMemo(
    () =>
      selectedProvider
        ? providers.filter((p) => p.id === selectedProvider)
        : providers,
    [providers, selectedProvider],
  );

  const bucketTotals = useMemo(
    () =>
      buckets.map((bucket) => {
        let sum = 0;
        for (const p of visibleProviders) {
          const pm = bucket.byProvider[p.id];
          if (pm) sum += metricValue(pm, metric);
        }
        return sum;
      }),
    [buckets, visibleProviders, metric],
  );

  const maxBucketValue = useMemo(() => {
    let max = 0;
    for (const v of bucketTotals) {
      if (v > max) max = v;
    }
    return max;
  }, [bucketTotals]);

  const inspectedBucket =
    activeIndex !== null && activeIndex >= 0 && activeIndex < buckets.length
      ? buckets[activeIndex]
      : null;

  const labelStep = Math.max(1, Math.ceil(buckets.length / (compact ? 5 : 7)));

  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 14,
        padding: 16,
        gap: 14,
      }}
    >
      {/* Top Row: Legend filter chips + Inspector */}
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {providers.map((p) => {
            const isSelected = selectedProvider === p.id;
            const dimmed = selectedProvider !== null && !isSelected;
            return (
              <Pressable
                key={p.id}
                accessibilityRole="button"
                onPress={() => onSelectProvider(isSelected ? null : p.id)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 999,
                  backgroundColor: isSelected ? theme.colors.surface2 : "transparent",
                  borderWidth: 1,
                  borderColor: isSelected ? p.color : theme.colors.border,
                  opacity: dimmed ? 0.45 : 1,
                }}
              >
                <View
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 999,
                    backgroundColor: p.color,
                  }}
                />
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: 12,
                    fontWeight: isSelected ? "600" : "500",
                  }}
                >
                  {p.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Bucket Inspector */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {inspectedBucket && activeIndex !== null ? (
            <>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 12,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {formatBucketTooltip(inspectedBucket.start, inspectedBucket.end, range)}
              </Text>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {formatMetric(bucketTotals[activeIndex] ?? 0, metric)}
              </Text>
              {visibleProviders.map((p) => {
                const pm = inspectedBucket.byProvider[p.id];
                const val = pm ? metricValue(pm, metric) : 0;
                if (val <= 0) return null;
                return (
                  <View
                    key={p.id}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      backgroundColor: theme.colors.surface2,
                      paddingHorizontal: 6,
                      paddingVertical: 2,
                      borderRadius: 6,
                    }}
                  >
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 999,
                        backgroundColor: p.color,
                      }}
                    />
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 11,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {formatMetricCompact(val, metric)}
                    </Text>
                  </View>
                );
              })}
            </>
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              Click or hover any bar to inspect
            </Text>
          )}
        </View>
      </View>

      {/* Plot Area */}
      {maxBucketValue <= 0 ? (
        <View
          style={{
            height: CHART_HEIGHT,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: theme.colors.surface2,
            borderRadius: 10,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            No recorded activity for this metric in the selected window.
          </Text>
        </View>
      ) : (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "stretch", gap: 8 }}>
            {/* Bars + Guide Lines */}
            <View style={{ flex: 1, height: CHART_HEIGHT, position: "relative" }}>
              {/* Horizontal Guide Lines */}
              {[0, 0.5, 1].map((frac) => (
                <View
                  key={frac}
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: frac * (CHART_HEIGHT - 1),
                    height: 1,
                    backgroundColor: theme.colors.border,
                    opacity: frac === 0 ? 0.9 : 0.45,
                  }}
                />
              ))}

              {/* Stacked Columns */}
              <View
                style={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "flex-end",
                  gap: buckets.length > 26 ? 3 : 5,
                  paddingHorizontal: 2,
                }}
              >
                {buckets.map((bucket, idx) => {
                  const total = bucketTotals[idx] ?? 0;
                  const isActive = activeIndex === idx;
                  const segments = visibleProviders
                    .map((p) => {
                      const pm = bucket.byProvider[p.id];
                      const val = pm ? metricValue(pm, metric) : 0;
                      return { id: p.id, color: p.color, val };
                    })
                    .filter((s) => s.val > 0);

                  const totalHeight =
                    total > 0 ? Math.max(3, (total / maxBucketValue) * (CHART_HEIGHT - 6)) : 0;

                  return (
                    <Pressable
                      key={bucket.start}
                      accessibilityRole="button"
                      onPress={() => setActiveIndex(isActive ? null : idx)}
                      onHoverIn={() => setActiveIndex(idx)}
                      onHoverOut={() => setActiveIndex((prev) => (prev === idx ? null : prev))}
                      style={{
                        flex: 1,
                        height: CHART_HEIGHT,
                        justifyContent: "flex-end",
                        alignItems: "center",
                        backgroundColor: isActive ? theme.colors.surface2 : "transparent",
                        borderRadius: 4,
                      }}
                    >
                      {totalHeight > 0 && (
                        <View
                          style={{
                            width: "100%",
                            height: totalHeight,
                            borderTopLeftRadius: 3,
                            borderTopRightRadius: 3,
                            overflow: "hidden",
                            flexDirection: "column-reverse",
                          }}
                        >
                          {segments.map((seg) => (
                            <View
                              key={seg.id}
                              style={{
                                width: "100%",
                                flexGrow: seg.val,
                                backgroundColor: seg.color,
                                opacity: isActive ? 1 : 0.88,
                              }}
                            />
                          ))}
                        </View>
                      )}
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Right Y-axis Labels */}
            <View
              style={{
                width: 48,
                height: CHART_HEIGHT,
                justifyContent: "space-between",
                alignItems: "flex-end",
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 10,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {formatMetricCompact(maxBucketValue, metric)}
              </Text>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 10,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {formatMetricCompact(maxBucketValue / 2, metric)}
              </Text>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 10,
                  fontVariant: ["tabular-nums"],
                }}
              >
                0
              </Text>
            </View>
          </View>

          {/* X-axis Labels */}
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              paddingRight: 56,
            }}
          >
            {buckets.map((bucket, idx) => {
              const show = idx === 0 || idx === buckets.length - 1 || idx % labelStep === 0;
              if (!show) return null;
              return (
                <Text
                  key={bucket.start}
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 10,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {formatBucketAxisLabel(bucket.start, range)}
                </Text>
              );
            })}
          </View>
        </View>
      )}
    </View>
  );
}
