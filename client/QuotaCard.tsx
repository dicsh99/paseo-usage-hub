import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import type { ProviderCard, QuotaBar } from "../shared/usage";
import { formatResetLabel } from "./format";

interface QuotaCardProps {
  card: ProviderCard;
  theme: PluginTheme;
  compact: boolean;
}

function barFillColor(bar: QuotaBar, accentColor: string, theme: PluginTheme): string {
  if (bar.tone === "danger") return theme.colors.statusDanger;
  if (bar.tone === "warning") return theme.colors.statusWarning;
  if (bar.tone === "muted") return theme.colors.foregroundMuted;
  return accentColor;
}

function QuotaBarRow({
  bar,
  accentColor,
  theme,
}: {
  bar: QuotaBar;
  accentColor: string;
  theme: PluginTheme;
}) {
  const pct = bar.percent !== null ? Math.min(100, Math.max(0, bar.percent)) : null;
  const fill = barFillColor(bar, accentColor, theme);
  const resetText = formatResetLabel(bar.resetsAt);

  const rightSummary = (() => {
    if (bar.usedText && bar.limitText) {
      return `${bar.usedText} / ${bar.limitText}`;
    }
    if (bar.usedText) return bar.usedText;
    if (pct !== null) return `${pct}%`;
    return "—";
  })();

  return (
    <View style={{ gap: 5 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            fontWeight: "500",
            flexShrink: 1,
          }}
        >
          {bar.label}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 12,
              fontWeight: "600",
              fontVariant: ["tabular-nums"],
            }}
          >
            {rightSummary}
          </Text>
          {pct !== null && bar.limitText !== null && (
            <Text
              style={{
                color: fill,
                fontSize: 11,
                fontWeight: "600",
                fontVariant: ["tabular-nums"],
              }}
            >
              {pct.toFixed(1)}%
            </Text>
          )}
        </View>
      </View>

      <View
        style={{
          height: 6,
          borderRadius: 999,
          backgroundColor: theme.colors.surface2,
          overflow: "hidden",
        }}
      >
        {pct !== null && (
          <View
            style={{
              height: "100%",
              width: `${Math.max(pct > 0 ? 2 : 0, pct)}%`,
              borderRadius: 999,
              backgroundColor: fill,
            }}
          />
        )}
      </View>

      {(bar.remainingText || resetText) && (
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              fontVariant: ["tabular-nums"],
            }}
          >
            {bar.remainingText ?? ""}
          </Text>
          {resetText && (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11,
              }}
            >
              {resetText}
            </Text>
          )}
        </View>
      )}
    </View>
  );
}

export function QuotaCard({ card, theme, compact }: QuotaCardProps) {
  const groupedBars: Array<{ group: string | null; items: QuotaBar[] }> = [];
  for (const bar of card.bars) {
    const existing = groupedBars.find((g) => g.group === bar.group);
    if (existing) {
      existing.items.push(bar);
    } else {
      groupedBars.push({ group: bar.group, items: [bar] });
    }
  }

  return (
    <View
      style={{
        flexGrow: 1,
        flexBasis: compact ? "100%" : 280,
        minWidth: compact ? undefined : 260,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 14,
        padding: 16,
        gap: 14,
      }}
    >
      {/* Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            style={{
              width: 9,
              height: 9,
              borderRadius: 999,
              backgroundColor:
                card.status === "error" ? theme.colors.statusDanger : card.accentColor,
            }}
          />
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 15,
              fontWeight: "600",
              letterSpacing: -0.2,
            }}
          >
            {card.name}
          </Text>
        </View>

        {card.planLabel && (
          <View
            style={{
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 999,
              paddingHorizontal: 8,
              paddingVertical: 2,
            }}
          >
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11,
                fontWeight: "500",
              }}
            >
              {card.planLabel}
            </Text>
          </View>
        )}
      </View>

      {card.status === "error" ? (
        <View
          style={{
            backgroundColor: theme.colors.surface2,
            borderRadius: 10,
            padding: 10,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12, lineHeight: 18 }}>
            {card.error ?? "Unable to load usage data."}
          </Text>
        </View>
      ) : (
        <>
          {/* Hero KPI */}
          {card.heroValue && (
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 28,
                  fontWeight: "700",
                  letterSpacing: -0.8,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {card.heroValue}
              </Text>
              {card.heroSubtext && (
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: "500",
                  }}
                >
                  {card.heroSubtext}
                </Text>
              )}
            </View>
          )}

          {/* Inset stat tiles */}
          {card.stats.length > 0 && (
            <View style={{ flexDirection: "row", gap: 8 }}>
              {card.stats.map((stat) => (
                <View
                  key={stat.label}
                  style={{
                    flex: 1,
                    backgroundColor: theme.colors.surface2,
                    borderRadius: 10,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    gap: 2,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: "500",
                    }}
                  >
                    {stat.label}
                  </Text>
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 14,
                      fontWeight: "600",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {stat.value}
                  </Text>
                  {stat.subtext && (
                    <Text
                      numberOfLines={1}
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 11,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {stat.subtext}
                    </Text>
                  )}
                </View>
              ))}
            </View>
          )}

          {/* Quota bars */}
          {groupedBars.length > 0 && (
            <View style={{ gap: 12 }}>
              {groupedBars.map((section) => (
                <View key={section.group ?? "default"} style={{ gap: 8 }}>
                  {section.group && (
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: "600",
                        textTransform: "uppercase",
                        letterSpacing: 0.4,
                      }}
                    >
                      {section.group}
                    </Text>
                  )}
                  <View style={{ gap: 10 }}>
                    {section.items.map((bar) => (
                      <QuotaBarRow
                        key={bar.id}
                        bar={bar}
                        accentColor={card.accentColor}
                        theme={theme}
                      />
                    ))}
                  </View>
                </View>
              ))}
            </View>
          )}
        </>
      )}
    </View>
  );
}
