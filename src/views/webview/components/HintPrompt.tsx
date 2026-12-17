import { useState } from "react";
import type { FormEvent } from "react";
import { HINT_STAGE_COUNT, MAX_HINT_PREDICTION_CHARS, nextHintStage, type HintProgress } from "../../../shared/hintSession";
import { useApp } from "../state/AppContext";

/** ヒントの前に予想を書く欄。ここではAIを呼ばず、ボタンを押したときだけ生成する。 */
export function HintPrompt() {
  const { viewModel, send } = useApp();
  const draft = viewModel?.hintDraft;
  // 生成中は隠す。失敗したときは、送った予想を入れた状態で表示し直す。
  if (!draft || viewModel.requestState === "preparing_guidance" || viewModel.requestState === "requesting_guidance") return null;
  return <HintPromptForm key={draft.id} draft={draft} disabled={!viewModel.canAskForGuidance}
    onStart={(prediction) => send({ type: "startHint", id: draft.id, prediction })}
    onCancel={() => send({ type: "cancelHint", id: draft.id })} />;
}

function HintPromptForm({ draft, disabled, onStart, onCancel }: {
  draft: { question?: string; prediction?: string };
  disabled: boolean;
  onStart: (prediction: string) => void;
  onCancel: () => void;
}) {
  const [prediction, setPrediction] = useState(draft.prediction ?? "");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!disabled) onStart(prediction);
  };
  return (
    <form className="learning-suggestion hint-prompt" aria-label="ヒントの前に予想を書く" onSubmit={submit}>
      <span className="material-symbols-outlined learning-suggestion-icon" aria-hidden="true">lightbulb</span>
      <label className="learning-suggestion-label" htmlFor="hint-prediction">どこが怪しいと思いますか？（任意）</label>
      <button type="button" className="learning-suggestion-close" aria-label="ヒントをやめる" title="やめる" onClick={onCancel}>
        <span className="material-symbols-outlined" aria-hidden="true">close</span>
      </button>
      {draft.question && <div className="hint-prompt-question" title={draft.question}>{draft.question}</div>}
      <input id="hint-prediction" type="text" autoFocus autoComplete="off" value={prediction} maxLength={MAX_HINT_PREDICTION_CHARS}
        placeholder="例: 12行目の user がまだ空なのでは" onChange={(event) => setPrediction(event.target.value)} />
      <button type="submit" className="learning-suggestion-accept" disabled={disabled}>ヒントを見る</button>
    </form>
  );
}

/** ヒントの回答の下に出す、続き・終了のボタン。最後のヒントにだけ出し、解けた段階は記録として残す。 */
export function HintActions({ entryId, hint, open, disabled, canAsk }: {
  entryId: string;
  hint: HintProgress;
  open: boolean;
  disabled: boolean;
  canAsk: boolean;
}) {
  const { send } = useApp();
  if (hint.solved) {
    return <div className="hint-actions solved">
      <span className="material-symbols-outlined" aria-hidden="true">check_circle</span>
      段階{hint.stage}で解けました
    </div>;
  }
  if (!open) return null;
  const next = nextHintStage(hint.stage);
  return (
    <div className="hint-actions">
      {next && <button type="button" disabled={disabled || !canAsk} onClick={() => send({ type: "continueHint", id: entryId })}>
        もう少しヒント（{next}/{HINT_STAGE_COUNT}）
      </button>}
      <button type="button" className="secondary" disabled={disabled} onClick={() => send({ type: "solveHint", id: entryId })}>
        {next ? "自分で解けた" : "解けた"}
      </button>
    </div>
  );
}
