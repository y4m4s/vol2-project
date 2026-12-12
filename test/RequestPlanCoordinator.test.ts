import assert from "node:assert/strict";
import Module from "node:module";
import * as path from "node:path";
import test from "node:test";
import { RequestPlanner } from "../src/services/RequestPlanner";
import { reconcileRequestPlan } from "../src/services/RequestPlanTransmission";
import type { GuidanceContext, NavigatorSettings } from "../src/shared/types";

const loader = Module as unknown as { _load(id: string, parent: unknown, isMain: boolean): unknown };
const originalLoad = loader._load;
loader._load = (id, parent, isMain) => id === "vscode" ? { workspace: { workspaceFolders: [] } } : originalLoad(id, parent, isMain);
const { RequestPlanCoordinator } = require("../src/application/coordinators/RequestPlanCoordinator") as typeof import("../src/application/coordinators/RequestPlanCoordinator");

test("externalized Ollama requests use the actual provider content depth at an atomic reference budget boundary", () => {
  const profile = { delimiter: "xml" as const, contextBudget: 4000, terse: true };
  const context: GuidanceContext = { referencedFiles: [], diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: [], referenceDocuments: [{
    id: "skill:1", sourceId: "source", path: "docs/SKILL.md", title: "Skill", kind: "skill", hash: "v1", text: "", startLine: 1, endLine: 1, reason: "selected", localOnly: false, mode: "procedure"
  }] };
  const plan = { kind: "manual" as const, assistanceDepth: "low" as const, categories: [], targetFiles: [], excludedGlobs: [], estimatedSizeText: "" };
  let found = false;
  for (let length = 50; length < 6000; length += 10) {
    context.referenceDocuments![0].text = "x".repeat(length);
    const low = reconcileRequestPlan(plan, { ...plan, context, modelProfile: profile });
    const high = reconcileRequestPlan(plan, { ...plan, assistanceDepth: "high", context, modelProfile: profile });
    if (low.referenceDocuments?.[0].included !== high.referenceDocuments?.[0].included) { found = true; break; }
  }
  assert.ok(found, "the fixture must exercise a real low/high budget difference");
  const coordinator = new RequestPlanCoordinator({ getSettings: () => ({ providerId: "copilot" }) } as never, {
    patchSession: () => {},
    getProviderId: () => "ollama", getModelProfile: () => profile
  });
  const externalized = coordinator.externalize({ context, requestPlan: plan }).requestPlan;
  const actual = reconcileRequestPlan(plan, { ...plan, assistanceDepth: "high", context, modelProfile: profile });
  assert.deepEqual(externalized.referenceDocuments, actual.referenceDocuments);
});


test("preparing and externalizing a request retains the captured file for subsequent rule searches only in host state", () => {
  const activeFilePath = path.resolve("src", "app.ts");
  const context: GuidanceContext = { activeFilePath, activeFileLanguage: "typescript", referencedFiles: [],
    diagnosticsSummary: [], recentEditsSummary: [], relatedSymbols: [] };
  const settings = { excludedGlobs: [], protectedExcludedGlobs: [] } as unknown as NavigatorSettings;
  const planner = new RequestPlanner();
  const coordinator = new RequestPlanCoordinator({ getSettings: () => settings } as never, { patchSession: () => {} });
  const prepared = planner.prepareGuidanceRequest(context, { activeFilePath: "src/app.ts", diagnosticsSummary: [] }, settings, "manual");
  const rerouted = coordinator.externalize(coordinator.externalize(prepared));
  assert.equal(rerouted.referenceActiveFilePath, activeFilePath);
  assert.equal(rerouted.context.activeFilePath, "app.ts");
  assert.equal("referenceActiveFilePath" in rerouted.context, false);
  assert.equal("referenceActiveFilePath" in rerouted.requestPlan, false);
});
loader._load = originalLoad;
