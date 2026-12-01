import assert from "node:assert/strict";
import test from "node:test";
import { canFallbackToTestedCopilot } from "../src/shared/copilotFallback";
import { conversationDestination, conversationRequirement, newEntryTransmissionClass, satisfiesRequirement } from "../src/shared/conversationTransmission";
import { normalizeRoutingSettings } from "../src/shared/providerRouting";
import type { AiProviderId, ConversationEntry, NavigatorSettings } from "../src/shared/types";

const { ProviderRoutingCoordinator } = require("../src/application/coordinators/ProviderRoutingCoordinator") as typeof import("../src/application/coordinators/ProviderRoutingCoordinator");

const loopback = { providerId: "lmStudio", modelId: "qwen", endpoint: "http://127.0.0.1:1234" };
const lan = { providerId: "lmStudio", modelId: "qwen", endpoint: "http://192.168.1.20:1234" };
const ollamaCloud = { providerId: "ollama", modelId: "gpt-oss:120b-cloud", endpoint: "http://127.0.0.1:11434" };
const cloud = { providerId: "copilot", modelId: "gpt" };
const localEntry = { id: "a1", role: "assistant", text: "a", transmissionClass: "localOnly" } as ConversationEntry;
const referenceEntry = { id: "a2", role: "assistant", text: "a", transmissionClass: "localOnly", requestPlan: { referenceLocalOnly: true } } as unknown as ConversationEntry;

test("送信区分: 会話が求める送信先を、除外した発言を除いて1つの規則で決める", () => {
  assert.equal(conversationRequirement([]), "any");
  assert.equal(conversationRequirement([{ transmissionClass: "cloudAllowed" } as ConversationEntry]), "any");
  assert.equal(conversationRequirement([localEntry]), "local");
  assert.equal(conversationRequirement([{ providerId: "ollama" } as ConversationEntry]), "local", "区分のない旧データは接続先の種類で安全側に判定する");
  assert.equal(conversationRequirement([referenceEntry]), "verifiedLocal");
  assert.equal(conversationRequirement([], true), "verifiedLocal");
  assert.equal(conversationRequirement([{ ...referenceEntry, transmissionClass: "excluded" }]), "any");
  assert.equal(satisfiesRequirement(conversationDestination(lan), "local"), true);
  assert.equal(satisfiesRequirement(conversationDestination(lan), "verifiedLocal"), false);
  assert.equal(satisfiesRequirement(conversationDestination(ollamaCloud), "local"), false);
  assert.equal(satisfiesRequirement(conversationDestination(cloud), "any"), true);
});

test("送信区分: 新しい発言は送信先の判定と同じ基準で区分する（Ollamaのクラウドモデルの回答はローカル限定にしない）", () => {
  assert.equal(newEntryTransmissionClass(conversationDestination(lan), false), "localOnly");
  assert.equal(newEntryTransmissionClass(conversationDestination(loopback), false), "localOnly");
  assert.equal(newEntryTransmissionClass(conversationDestination(ollamaCloud), false), "cloudAllowed");
  assert.equal(newEntryTransmissionClass(conversationDestination(cloud), false), "cloudAllowed");
  assert.equal(newEntryTransmissionClass(conversationDestination(cloud), true), "localOnly");
  assert.equal(newEntryTransmissionClass(conversationDestination(cloud), false, [{ providerId: "lmStudio" } as ConversationEntry]), "localOnly");
});

test("送信区分: Copilotへの自動切り替えも同じ判定を使う", () => {
  const settings = { routing: { mode: "automatic", allowedProviderIds: ["lmStudio", "copilot"] } } as NavigatorSettings;
  assert.equal(canFallbackToTestedCopilot(settings, [referenceEntry], true), false);
  assert.equal(canFallbackToTestedCopilot(settings, [{ ...localEntry, transmissionClass: "excluded" }], true), true);
});

function routingHarness(current: AiProviderId, models: { providerId: string; modelId: string; endpoint?: string }[]) {
  let active = current;
  const activations: string[] = [];
  const tested = models.map(model => ({ ...model, profileSource: { maxInputTokens: 32000 } }));
  const coordinator = new ProviderRoutingCoordinator({ getProviderId: () => active, getState: () => "connected", getTestedModels: () => tested,
    getConnectedModel: () => tested.find(model => model.providerId === active),
    activateTestedProvider: (id: AiProviderId) => { active = id; activations.push(id); return true; }
  } as never, { getToday: () => ({ inputTokens: 0, outputTokens: 0, requestCount: 0 }), getRecordedCostUsd: () => 0 } as never);
  const settings = { dailyTokenLimit: 0, routing: normalizeRoutingSettings({ mode: "automatic", allowedProviderIds: ["lmStudio", "ollama", "copilot"] }) } as NavigatorSettings;
  return { coordinator, settings, activations };
}

test("送信区分: 自動の接続先選択は、ローカルLLMの会話をLAN上のローカルLLMへ送れ、クラウドとOllamaのクラウドモデルへは送らない", async () => {
  const stay = routingHarness("lmStudio", [lan, cloud]);
  assert.equal((await stay.coordinator.prepare(stay.settings, [localEntry], "stream")).ok, true);
  assert.deepEqual(stay.activations, []);

  const toLocal = routingHarness("copilot", [cloud, lan]);
  assert.equal((await toLocal.coordinator.prepare(toLocal.settings, [localEntry], "stream")).ok, true);
  assert.deepEqual(toLocal.activations, ["lmStudio"]);

  const onlyCloud = routingHarness("copilot", [cloud, ollamaCloud]);
  assert.equal((await onlyCloud.coordinator.prepare(onlyCloud.settings, [localEntry], "stream")).ok, false);
});

test("送信区分: ローカル限定の参照資料を含む会話は、自動の接続先選択でもこのPC上のローカルLLMだけを使う", async () => {
  const lanOnly = routingHarness("lmStudio", [lan, cloud]);
  assert.equal((await lanOnly.coordinator.prepare(lanOnly.settings, [referenceEntry], "stream")).ok, false);
  const local = routingHarness("lmStudio", [loopback, cloud]);
  assert.equal((await local.coordinator.prepare(local.settings, [referenceEntry], "stream")).ok, true);
});
