import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getHistoryRpc, getOverviewRpc, type ProviderCard } from "./shared/usage";
import { fetchAntigravityCard } from "./server/antigravity";
import { fetchClaudeCard } from "./server/claude";
import { fetchCodexCard } from "./server/codex";
import { fetchCursorCard } from "./server/cursor";
import { buildUsageHistory } from "./server/history";

export default function contribute(server: PluginServerContext) {
  server.handle(getOverviewRpc, async ({ force }) => {
    const [cursor, antigravity, codex, claude] = await Promise.all([
      fetchCursorCard(Boolean(force)),
      fetchAntigravityCard(Boolean(force)),
      fetchCodexCard(Boolean(force)),
      fetchClaudeCard(Boolean(force)),
    ]);

    const providers = [cursor, antigravity, codex, claude].filter(
      (card): card is ProviderCard => card !== null,
    );

    return {
      fetchedAt: new Date().toISOString(),
      providers,
    };
  });

  server.handle(getHistoryRpc, async ({ range, force }) => {
    return buildUsageHistory(range, Boolean(force));
  });

  return () => {};
}
