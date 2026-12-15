import {
  ContextCategoryKey,
  AutomaticGuidanceObservation,
  AssistanceDepth,
  GuidanceContext,
  GuidanceKind,
  NavigatorContextPreview,
  NavigatorSettings,
  RequestPlanCategory,
  RequestPlanFile,
  RequestPlanSnapshot,
  SlashCommand,
  SlashCommandScope
} from "../shared/types";
import { applySkillContextPreset, getSkillContextPreset } from "./contextPreset";
import { isPathExcluded } from "./globMatch";

export interface PreparedGuidanceRequest {
  /** Captured editor path for host-side rule matching, kept outside the provider context. */
  referenceActiveFilePath?: string;
  automaticObservation?: AutomaticGuidanceObservation;
  context: GuidanceContext;
  requestPlan: RequestPlanSnapshot;
}

// 手動・常時とも、推論強度が低の場合は送信文脈を必要最小限に絞る。
// docs/11 §11.1: 推論強度が低 = アクティブファイル・選択範囲・Diagnostics・最近の編集 /
// 推論強度が高 = 上記に加えて関連ファイル・ディレクトリ構造
const LOW_DEPTH_CONTEXT_LIMITS = {
  diagnostics: 5,
  recentEdits: 5,
  relatedSymbols: 8
} as const;

import { guidanceContentDepth } from "./GuidanceDepthPolicy";

export class RequestPlanner {
  public prepareGuidanceRequest(
    context: GuidanceContext,
    preview: NavigatorContextPreview,
    settings: NavigatorSettings,
    kind: GuidanceKind,
    assistanceDepth?: AssistanceDepth,
    slashCommand?: SlashCommand,
    slashCommandScope?: SlashCommandScope,
    automaticObservation?: AutomaticGuidanceObservation
  ): PreparedGuidanceRequest {
    const excludedGlobs = this.getEffectiveExcludedGlobs(settings);
    const fileExcluded = context.activeFilePath ? this.isPathExcluded(context.activeFilePath, excludedGlobs) : false;
    const referencedFiles = (context.referencedFiles ?? []).filter((file) => !this.isPathExcluded(file.path, excludedGlobs));
    const effectiveDepth = guidanceContentDepth(settings.providerId, assistanceDepth);
    // ファイル参照・ワークスペースツリーの送信可否はユーザーが選んだ低/高にそのまま従う。
    // Ollamaでも「低」なら送らない（guidanceContentDepthはOllamaを常にhigh扱いするため、ここでは使わない）。
    const referencedFilesDepth = assistanceDepth ?? "low";
    const observation = kind === "always" && !fileExcluded && context.activeFilePath
      ? automaticObservation : undefined;
    const filteredContext: GuidanceContext = {
      referenceDocuments: context.referenceDocuments,
      withheldReferenceDocuments: context.withheldReferenceDocuments,
      referenceRevision: context.referenceRevision,
      activeFilePath: context.activeFilePath,
      activeFileLanguage: context.activeFileLanguage,
      activeFileExcerpt: !fileExcluded ? context.activeFileExcerpt : undefined,
      selectedText: !fileExcluded ? context.selectedText : undefined,
      workspaceTree: referencedFilesDepth === "high" ? context.workspaceTree : undefined,
      referencedFiles: referencedFilesDepth === "high" ? referencedFiles : [],
      diagnosticsSummary: !fileExcluded ? context.diagnosticsSummary : [],
      recentEditsSummary: !fileExcluded ? context.recentEditsSummary : [],
      relatedSymbols: !fileExcluded ? context.relatedSymbols : [],
      projectSummary: context.projectSummary,
      additionalContext: context.additionalContext
    };

    if (effectiveDepth === "low") {
      this.applyLowDepthContextLimits(filteredContext);
    }

    // ① スキル別の文脈プリセットを適用し、このスキルに不要なカテゴリを落とす。
    const presetAllow = getSkillContextPreset(slashCommand);
    const finalContext = applySkillContextPreset(filteredContext, slashCommand);

    return {
      referenceActiveFilePath: context.activeFilePath,
      automaticObservation: observation,
      context: finalContext,
      requestPlan: {
        kind,
        assistanceDepth: assistanceDepth ?? "low",
        slashCommand,
        slashCommandScope,
        categories: [...this.applyPresetNotes(
          this.buildCategories(context, finalContext, fileExcluded),
          presetAllow,
          slashCommand
        ), ...(kind === "always" ? [{
          key: "automaticObservation" as const, label: "自動判断情報",
          description: "発火理由・カーソル周辺・編集範囲・診断の増減・選択範囲" + (observation?.struggle ? "・つまずきの推定（信号・対象行・経過時間）" : ""),
          enabled: !fileExcluded, included: Boolean(observation),
          note: observation
            ? `${observation.triggerReasons.join(", ")} / L${observation.cursor?.line ?? "?"} / 選択${observation.selectionPresent ? "あり" : "なし"} / 診断追加${observation.diagnostics?.added.length ?? 0}・解消${observation.diagnostics?.resolvedCount ?? 0}` + (observation.struggle ? " / つまずき推定あり" : "")
            : "対象の観測情報がないか、除外設定に一致したため送信しません"
        }] : [])],
        targetFiles: this.buildTargetFiles(context, finalContext, fileExcluded, excludedGlobs).map((file) =>
          observation && file.path === context.activeFilePath
            ? { ...file, included: true, excludedReason: undefined,
                sizeText: this.toReadableSize(this.byteLength(JSON.stringify(observation)) + this.byteLength(
                  `${finalContext.activeFileExcerpt ?? ""}${finalContext.selectedText ?? ""}${finalContext.diagnosticsSummary.map((item) => item.message).join("")}${finalContext.recentEditsSummary.join("")}${finalContext.relatedSymbols.join("")}`
                )) }
            : file),
        excludedGlobs,
        estimatedSizeText: this.estimateSizeText(finalContext, preview) + (observation
          ? ` + 自動判断 ${this.toReadableSize(this.byteLength(JSON.stringify(observation)))}` : "")
      }
    };
  }

  // プリセットで除外されたカテゴリは、リクエストプラン上で理由を明示する（UI の整合）。
  private applyPresetNotes(
    categories: RequestPlanCategory[],
    presetAllow: Set<ContextCategoryKey> | undefined,
    slashCommand?: SlashCommand
  ): RequestPlanCategory[] {
    if (!presetAllow || !slashCommand) {
      return categories;
    }

    return categories.map((category) =>
      !category.enabled || presetAllow.has(category.key) || category.key === "additionalContext"
        ? category
        : { ...category, included: false, note: `/${slashCommand} では送信しません` }
    );
  }

  private applyLowDepthContextLimits(context: GuidanceContext): void {
    // Collector already bounds the viewport. Let PromptBuilder allocate the actual
    // model budget instead of silently discarding its evidence a second time.

    context.diagnosticsSummary = context.diagnosticsSummary.slice(0, LOW_DEPTH_CONTEXT_LIMITS.diagnostics);
    context.recentEditsSummary = context.recentEditsSummary.slice(0, LOW_DEPTH_CONTEXT_LIMITS.recentEdits);
    context.relatedSymbols = context.relatedSymbols.slice(0, LOW_DEPTH_CONTEXT_LIMITS.relatedSymbols);
    context.workspaceTree = undefined;
    context.referencedFiles = [];
  }

  private buildCategories(
    rawContext: GuidanceContext,
    context: GuidanceContext,
    fileExcluded: boolean
  ): RequestPlanCategory[] {
    return [
      this.createCategory(
        "activeFile",
        "アクティブファイル断片",
        "現在編集中のファイルの内容",
        true,
        Boolean(context.activeFileExcerpt),
        this.describeFileCategoryNote(fileExcluded, rawContext.activeFilePath, context.activeFileExcerpt)
      ),
      this.createCategory(
        "selection",
        "選択範囲",
        "エディタで選択している範囲",
        true,
        Boolean(context.selectedText),
        this.describeSelectionCategoryNote(fileExcluded, rawContext.selectedText)
      ),
      this.createCategory(
        "diagnostics",
        "診断情報",
        "エラーや警告の情報",
        true,
        context.diagnosticsSummary.length > 0,
        this.describeDiagnosticsCategoryNote(fileExcluded, rawContext.diagnosticsSummary, context.diagnosticsSummary)
      ),
      this.createCategory(
        "recentEdits",
        "最近の編集範囲",
        "直近で編集した箇所",
        true,
        context.recentEditsSummary.length > 0,
        this.describeCollectionNote(fileExcluded, rawContext.recentEditsSummary.length, context.recentEditsSummary, "最近の編集はまだ記録されていません")
      ),
      this.createCategory(
        "relatedSymbols",
        "関連シンボル",
        "現在位置から推定した関数や変数の候補",
        true,
        context.relatedSymbols.length > 0,
        this.describeCollectionNote(fileExcluded, rawContext.relatedSymbols.length, context.relatedSymbols, "関連シンボル候補はまだありません")
      ),
      this.createCategory(
        "workspaceTree",
        "ディレクトリ構造",
        "ワークスペース内のファイル配置",
        true,
        Boolean(context.workspaceTree?.treeText),
        context.workspaceTree?.treeText ? "ワークスペース構造を送信します" : "ディレクトリ構造は送信しません"
      ),
      this.createCategory(
        "referencedFiles",
        "関連ファイル",
        "開いているファイル、診断、最近の編集、同一ディレクトリから選んだ候補",
        true,
        context.referencedFiles.length > 0,
        context.referencedFiles.length > 0
          ? `${context.referencedFiles.length}件の関連ファイル断片を送信します`
          : "関連ファイル候補はありません"
      ),
      this.createCategory(
        "projectSummary",
        "プロジェクト概要",
        "次の一手を考えるための薄いプロジェクト文脈",
        true,
        Boolean(context.projectSummary),
        context.projectSummary
          ? `${this.formatProjectScope(context.projectSummary.scope)}でプロジェクト概要を送信します`
          : "プロジェクト概要は送信しません"
      ),
      this.createCategory(
        "additionalContext",
        "追加コンテキスト",
        "ユーザーが入力した補足文脈",
        true,
        Boolean(context.additionalContext),
        context.additionalContext ? "入力された補足文脈を送信します" : "追加コンテキストは入力されていません"
      ),
      this.createCategory(
        "conversationHistory",
        "過去の会話",
        "この相談に保存済みの過去メッセージ",
        false,
        false,
        "コンテキスト増大を防ぐためAIへ自動送信しません"
      )
    ];
  }

  private buildTargetFiles(
    rawContext: GuidanceContext,
    filteredContext: GuidanceContext,
    fileExcluded: boolean,
    excludedGlobs: string[]
  ): RequestPlanFile[] {
    const files: RequestPlanFile[] = [];
    const includedReferencedFiles = new Map(filteredContext.referencedFiles.map((file) => [file.path, file]));

    if (rawContext.activeFilePath) {
      const includedSize = this.byteLength(
        `${filteredContext.activeFileExcerpt ?? ""}${filteredContext.selectedText ?? ""}${filteredContext.diagnosticsSummary.map((item) => item.message).join("")}${filteredContext.recentEditsSummary.join("")}${filteredContext.relatedSymbols.join("")}`
      );

      const included = Boolean(
        !fileExcluded &&
          (filteredContext.activeFileExcerpt ||
            filteredContext.selectedText ||
            filteredContext.diagnosticsSummary.length > 0 ||
            filteredContext.recentEditsSummary.length > 0 ||
            filteredContext.relatedSymbols.length > 0)
      );

      files.push({
        path: rawContext.activeFilePath,
        sizeText: this.toReadableSize(includedSize),
        included,
        excludedReason: included
          ? undefined
          : fileExcluded
            ? "除外 glob に一致したため送信しません"
            : "送信できる文脈がまだありません"
      });
    }

    for (const rawFile of rawContext.referencedFiles ?? []) {
      if (rawFile.path === rawContext.activeFilePath) {
        continue;
      }

      const filteredFile = includedReferencedFiles.get(rawFile.path);
      const excluded = this.isPathExcluded(rawFile.path, excludedGlobs);
      const included = Boolean(
        filteredFile &&
          (filteredFile.excerpt ||
            filteredFile.diagnosticsSummary.length > 0 ||
            filteredFile.recentEditsSummary.length > 0)
      );
      const size = filteredFile
        ? this.byteLength(
            `${filteredFile.excerpt ?? ""}${filteredFile.diagnosticsSummary.map((item) => item.message).join("")}${filteredFile.recentEditsSummary.join("")}`
          )
        : 0;

      files.push({
        path: rawFile.path,
        sizeText: this.toReadableSize(size),
        included,
        excludedReason: included
          ? undefined
          : excluded
            ? "除外 glob に一致したため送信しません"
            : "送信できる文脈がまだありません"
      });
    }

    return files;
  }

  private estimateSizeText(context: GuidanceContext, _preview: NavigatorContextPreview): string {
    const byteLength = this.byteLength(
      `${context.activeFileExcerpt ?? ""}${context.selectedText ?? ""}${context.workspaceTree?.treeText ?? ""}${context.referencedFiles.map((file) => `${file.excerpt ?? ""}${file.diagnosticsSummary.map((item) => item.message).join("")}${file.recentEditsSummary.join("")}`).join("")}${context.diagnosticsSummary.map((item) => item.message).join("")}${context.recentEditsSummary.join("")}${context.relatedSymbols.join("")}${this.projectSummaryText(context)}${context.additionalContext ?? ""}`
    );

    const categories = [
      context.activeFileExcerpt ? "ファイル" : undefined,
      context.selectedText ? "選択範囲" : undefined,
      context.workspaceTree?.treeText ? "構造" : undefined,
      context.referencedFiles.length > 0 ? "関連ファイル" : undefined,
      context.diagnosticsSummary.length > 0 ? "diagnostics" : undefined,
      context.recentEditsSummary.length > 0 ? "recentEdits" : undefined,
      context.relatedSymbols.length > 0 ? "symbols" : undefined,
      context.projectSummary ? "project" : undefined,
      context.additionalContext ? "追加" : undefined
    ].filter((value): value is string => Boolean(value));

    return `${this.toReadableSize(byteLength)} / ${categories.length}カテゴリ`;
  }

  private createCategory(
    key: ContextCategoryKey,
    label: string,
    description: string,
    enabled: boolean,
    included: boolean,
    note?: string
  ): RequestPlanCategory {
    return {
      key,
      label,
      description,
      enabled,
      included,
      note
    };
  }

  private formatProjectScope(scope: NonNullable<GuidanceContext["projectSummary"]>["scope"]): string {
    switch (scope) {
      case "deep":
        return "Deep";
      case "project":
        return "Project";
      case "project-lite":
      default:
        return "Project-lite";
    }
  }

  private projectSummaryText(context: GuidanceContext): string {
    const summary = context.projectSummary;
    if (!summary) {
      return "";
    }

    return [
      summary.scope,
      ...summary.openFiles,
      ...summary.diagnosticsSummary,
      ...summary.recentEditsSummary,
      ...summary.todoSummary,
      ...summary.manifestSummary,
      ...summary.docsSummary
    ].join("");
  }

  private describeFileCategoryNote(fileExcluded: boolean, activeFilePath?: string, excerpt?: string): string | undefined {
    if (fileExcluded) {
      return "除外設定に一致したため、このファイルは送信対象外です";
    }

    if (!activeFilePath) {
      return "アクティブファイルがありません";
    }

    if (!excerpt) {
      return "本文抜粋がまだ取得できていません";
    }

    return "現在の表示範囲や選択範囲から本文を抜粋します";
  }

  private describeSelectionCategoryNote(fileExcluded: boolean, rawSelection?: string): string | undefined {
    if (fileExcluded) {
      return "除外設定に一致したため、選択範囲も送信しません";
    }

    if (!rawSelection) {
      return "選択範囲がないため送信しません";
    }

    return "現在の選択範囲を優先して送信します";
  }

  private describeDiagnosticsCategoryNote(
    fileExcluded: boolean,
    rawDiagnostics: GuidanceContext["diagnosticsSummary"],
    diagnostics: GuidanceContext["diagnosticsSummary"]
  ): string | undefined {
    if (fileExcluded) {
      return "除外設定に一致したため、診断情報も送信しません";
    }

    if (rawDiagnostics.length === 0) {
      return "現在のファイルに診断情報はありません";
    }

    return `${diagnostics.length}件の診断情報を送信します`;
  }

  private describeCollectionNote(
    fileExcluded: boolean,
    rawCount: number,
    values: string[],
    emptyMessage: string
  ): string | undefined {
    if (fileExcluded) {
      return "除外設定に一致したため送信しません";
    }

    if (rawCount === 0) {
      return emptyMessage;
    }

    return values.join(" / ");
  }

  // 一致判定は globMatch に集約する（ContextCollector と同じ実装を使うため）。
  /** 保護パターンと追加の除外パターンのどちらかに一致するか（送信対象の判定と同じ規則）。 */
  public isFileExcluded(filePath: string, settings: NavigatorSettings): boolean {
    return this.isPathExcluded(filePath, this.getEffectiveExcludedGlobs(settings));
  }

  private isPathExcluded(filePath: string, patterns: readonly string[]): boolean {
    return isPathExcluded(filePath, patterns);
  }

  private getEffectiveExcludedGlobs(settings: NavigatorSettings): string[] {
    return [...new Set([...settings.protectedExcludedGlobs, ...settings.excludedGlobs])];
  }

  private byteLength(value: string): number {
    return Buffer.byteLength(value, "utf8");
  }

  private toReadableSize(bytes: number): string {
    if (bytes < 1024) {
      return `${bytes} B`;
    }

    return `${(bytes / 1024).toFixed(1)} KB`;
  }
}
