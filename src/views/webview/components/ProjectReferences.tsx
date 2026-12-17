import type { ProjectReferenceView } from "../../../shared/referenceContext";
import { useApp } from "../state/AppContext";

/** リポジトリで見つけた規約・ADR・Skills。会話ごとの添付とは別に、プロジェクトの全会話に適用する。 */
export function ProjectReferences({ project, disabled }: { project: ProjectReferenceView; disabled: boolean }) {
  const { viewModel, send } = useApp();
  const inUse = project.access !== "off";
  // 取り消しを確認できない間は、許可済みでもローカル限定として扱われる。
  const localOnly = project.access === "local" || project.items.some(item => item.source.localOnly);
  const withheld = inUse && localOnly && viewModel?.connectionState === "connected" && viewModel.providerIsVerifiedLocal !== true;
  const configure = () => send({ type: "configureProjectReferences" });

  return <div className="reference-source-item project-references" role="group" aria-label="プロジェクトの規約・ADR・Skills">
    <div className="reference-source-row">
      <span className="material-symbols-outlined reference-attachment-icon" aria-hidden="true">account_tree</span>
      <span className="reference-source-name"><span>プロジェクトの規約・ADR・Skills</span></span>
      {inUse && <span className="reference-source-badge" data-withheld={withheld} title={withheld ? "ローカル限定のため、この接続先には送信しません" : localOnly ? "ローカル限定" : "外部AIへの送信を許可済み"}>
        {withheld ? "この接続先では未使用" : localOnly ? "ローカル" : "外部可"}
      </span>}
      <button type="button" disabled={disabled} onClick={configure}>{inUse ? "利用設定" : "使う"}</button>
    </div>
    {!inUse && <small>{project.items.length}か所を見つけました。許可するまで、内容は読み込まず送信もしません: {project.items.map(item => item.path).join("、")}</small>}
    {inUse && !project.items.length && <small role="status">対象の場所にファイルがありません</small>}
    {inUse && project.items.map(item => <div key={item.source.id} className="project-reference-location">
      <div className="reference-source-row">
        <label className="reference-source-name" title={item.location}>
          <input className="reference-source-toggle" type="checkbox" role="switch" aria-label={`${item.path}を有効にする`} aria-checked={item.source.enabled}
            checked={item.source.enabled} disabled={disabled}
            onChange={event => send({ type: "setContextSourceEnabled", id: item.source.id, enabled: event.target.checked })} />
          <span>{item.path}</span>
        </label>
        {item.source.directory && item.source.enabled && <small>{item.status === "scanning" ? "更新中" : `${item.documents.length}件`}</small>}
      </div>
      {item.errors.length > 0 && <details className="reference-source-notices">
        <summary title="クリックで詳細を表示">確認事項 <span>{item.errors.length}件</span></summary>
        <ul className="reference-source-notice-list">{item.errors.map(error => <li key={error}>{error}</li>)}</ul>
      </details>}
      {item.documents.length > 0 && <details className="reference-source-management">
        <summary>ファイル一覧</summary>
        <ul>
          {item.documents.slice(0, 100).map(doc => <li key={doc.id} title={doc.description}><button type="button" disabled={disabled}
            onClick={() => send({ type: "openContextDocument", id: doc.id })}>{doc.path}</button></li>)}
          {item.documents.length > 100 && <li>ほか{item.documents.length - 100}件</li>}
        </ul>
      </details>}
    </div>)}
  </div>;
}
