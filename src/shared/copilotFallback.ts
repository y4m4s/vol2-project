import type { ConversationEntry, NavigatorSettings } from "./types";
import { normalizeRoutingSettings } from "./providerRouting";
import { conversationRequirement } from "./conversationTransmission";

export function canFallbackToTestedCopilot(
  settings: NavigatorSettings,
  history: readonly ConversationEntry[],
  copilotIsTested: boolean
): boolean {
  const routing = normalizeRoutingSettings(settings.routing);
  return routing.mode === "automatic" &&
    routing.allowedProviderIds.includes("copilot") &&
    copilotIsTested &&
    conversationRequirement(history) === "any";
}
