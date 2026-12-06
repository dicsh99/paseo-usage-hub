import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { UsageDashboard } from "./client/UsageDashboard";

function UsageSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Activity"
      label="Usage"
      active={currentScreen?.screenId === "usage"}
      onPress={() => openScreen({ screenId: "usage" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "usage",
    title: "Usage",
    Component: UsageDashboard,
  });

  client.addSidebarHeaderItem({
    id: "usage",
    title: "Usage",
    Component: UsageSidebarItem,
  });

  client.addCommandCenterItem({
    id: "open-usage",
    title: "Open Usage",
    icon: "Activity",
    keywords: ["usage", "quota", "limits", "tokens", "cost", "cursor", "antigravity", "codex"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "usage" });
    },
  });

  client.addSlashCommand({
    name: "usage",
    description: "Open Usage Hub dashboard",
    argumentHint: "",
    context: "workspace",
    onSubmit({ openScreen }) {
      openScreen({ screenId: "usage" });
    },
  });

  return () => {};
}
