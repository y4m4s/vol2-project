import * as vscode from "vscode";
import { guidanceContentDepth } from "../../services/GuidanceDepthPolicy";
import type { PreparedGuidanceRequest } from "../../services/RequestPlanner";
import type { SettingsService } from "../../services/SettingsService";
import { reconcileRequestPlan } from "../../services/RequestPlanTransmission";
import type { ModelProfile } from "../../services/ModelProfile";
import type { GuidancePromptInput } from "../../services/PromptBuilder";
import {
  createExternalGuidanceRequest,
  resolveWorkspaceDisplayPath,
  type WorkspaceRootPath
} from "../../services/WorkspacePathPolicy";
import type {
  GuidanceContext,
  NavigatorSessionState,
  RequestPlanSnapshot
} from "../../shared/types";

export interface RequestPlanCoordinatorHost {
  patchSession(partial: Partial<NavigatorSessionState>): void;
  getModelProfile?(): ModelProfile;
  getProviderId?(): ReturnType<SettingsService["getSettings"]>["providerId"];
  getPromptExtras?(context: GuidanceContext, plan: RequestPlanSnapshot, userPrompt?: string): Pick<GuidancePromptInput, "knowledgeItems" | "feedbackTendency" | "conversationMemory" | "learnerBackground">;
}

export class RequestPlanCoordinator {
  public constructor(
    private readonly settingsService: SettingsService,
    private readonly host: RequestPlanCoordinatorHost
  ) {}

  public externalize(prepared: PreparedGuidanceRequest, userPrompt?: string): PreparedGuidanceRequest {
    const result = createExternalGuidanceRequest(prepared.context, prepared.requestPlan, this.getWorkspaceRoots());
    result.requestPlan = reconcileRequestPlan(result.requestPlan, {
      ...result.requestPlan,
      context: result.context,
      automaticObservation: prepared.automaticObservation,
      userPrompt,
      assistanceDepth: guidanceContentDepth(this.host.getProviderId?.() ?? this.settingsService.getSettings().providerId, prepared.requestPlan.assistanceDepth),
      ...this.host.getPromptExtras?.(result.context, result.requestPlan, userPrompt),
      modelProfile: this.host.getModelProfile?.()
    });
    return { ...prepared, ...result };
  }

  /** 開けたかどうかを返す。開けないときは理由を表示する。 */
  public async openReferencedFile(displayPath: string, line?: number): Promise<boolean> {
    const resolvedPath = resolveWorkspaceDisplayPath(displayPath, this.getWorkspaceRoots());
    if (!resolvedPath) {
      this.host.patchSession({
        statusMessage: { kind: "warning", text: "ワークスペース内の参照ファイルとして開けませんでした。" }
      });
      return false;
    }

    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(resolvedPath));
      const editor = await vscode.window.showTextDocument(document, { preserveFocus: false });
      if (line !== undefined) {
        const position = new vscode.Position(Math.max(0, Math.min(document.lineCount - 1, Math.floor(line) - 1)), 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
      return true;
    } catch {
      this.host.patchSession({
        statusMessage: { kind: "warning", text: "参照ファイルが移動または削除されているため開けませんでした。" }
      });
      return false;
    }
  }

  private getWorkspaceRoots(): WorkspaceRootPath[] {
    return (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
      name: folder.name,
      fsPath: folder.uri.fsPath
    }));
  }
}
