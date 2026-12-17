# NaviCom

[![Powered by OrcaRouter](https://img.shields.io/badge/Powered_by-OrcaRouter-2563eb)](https://www.orcarouter.ai/ref/ref_ca9caab6221888bc490e)

**ペアプログラミングのナビゲーター役を担う、VS Code 向け AI 学習支援拡張機能**

NaviCom は、コーディング中の詰まりを自力で解決する力を育てることを目的とした VS Code 拡張機能です。  
GitHub Copilot、LM Studio、Ollama、OrcaRouterを利用し、「答えの代行」ではなく「考え方・観点・切り分け方」の提示に特化したアドバイスを提供します。

---

## コンセプト

- ペアプログラミングにおけるナビゲーター役を AI に担わせる
- 正解を与えるのではなく、考えるための観点・確認ポイント・次に見るべき箇所を提案する
- コードの変更・自動実行・ターミナル操作は行わない
- 詰まりや学びを個人ナレッジとして手元に蓄積し、次回以降に活かせるようにする

---

## できること

### 文脈を踏まえた AI 相談

現在開いているファイル・選択範囲・診断情報・直近の編集内容・関連シンボルを自動で収集し、プロジェクトの文脈に沿ったアドバイスを返します。入力欄から自由なテキストで補足情報を追加することもできます。

外部AIへ送るファイルパスはワークスペース相対パスへ変換されます。

「追加コンテキスト」は、会話ごとのテキスト入力と「＋追加」からのファイル・フォルダー添付で補足できます。フォルダーは入れ子まで読み込み、本文をローカルで索引化します。通常は質問に関連する箇所を検索してAIへ渡し、「常に含める」で選んだファイルは全文を渡します。添付は既定でローカル限定です。外部AIで利用する場合は、添付の「利用設定」から送信を許可してください。

通常の添付でも `SKILL.md` を認識します。直接添付したSkillと「常に含める」で選んだSkillを常時適用し、フォルダー内のその他のSkillsは手動相談時にAIが選択できます。スクリプトは実行しません。ADRなどのMarkdownに `status: superseded` 等のメタデータがあれば、通常の検索候補から除外します。詳しい設定と制限は[追加コンテキストと添付資料](docs/17-reference-context.md)を参照してください。

回答の下には、トークン数・参照件数と評価・保存・コピーを横並びに表示します。参照件数にホバーするかフォーカスすると、その回答に渡した作業ファイル・添付資料・Skillsのカードを確認できます。クリックでカードを固定できます。

### チームの規約・ADR・Skillsの自動参照

リポジトリの `AGENTS.md`・`CONTRIBUTING.md`・`docs/adr/`・`.navicom/rules/`・`.navicom/skills/` などを自動で見つけます。「追加コンテキスト」の「プロジェクトの規約・ADR・Skills」で一度許可すると、そのプロジェクトのすべての会話で使えます。許可するまで本文は読み込まず、AIにも送りません。対象の場所と動作は[プロジェクトの規約・ADR・Skillsの自動参照](docs/22-project-references.md)を参照してください。

### 段階的ヒント（`/hint`）

答えをすぐに出さず、「見る場所 → 考え方 → 具体的な説明」の3段階で、必要な分だけ手がかりを出します。先に自分の予想を書いておくと、合っている点とずれている点から返します（任意）。どの段階で解けたかは会話に残ります（[仕様](docs/23-staged-hints.md)）。

### 相談履歴の保存・再閲覧

相談ごとに独立した履歴が作成され、質問と回答を専用画面へ保存して後から再閲覧できます。同じ相談での手動の質問には、要件の原文と入力予算内の会話メモリを引き継ぎます。AIサービス側に履歴の保持を任せず、NaviComが各リクエストに必要な情報を組み立てます。自動助言には会話メモリを含めません。追加コンテキストと添付の設定も会話ごとに保存され、変更は次回の質問または自動助言から反映されます。参照カード内の作業ファイルはクリックしてVS Codeで開けます。履歴とナレッジの削除は、誤操作を防ぐため二度押しで確定します。

### 常時モードと必要時モード

- **必要時モード**: 
　ユーザーが明示的に質問を送ったときだけアドバイスを返します。
- **常時モード**: 
　編集・選択・診断の変化をトリガーに、自動で作業文脈を読んでフィードバックします。
　発話頻度はアイドル時間・インターバル・重複抑制・一時停止で制御されます。

### 個人ナレッジの蓄積と再利用

有用な回答からナレッジ下書きを作成できます。AIが整理した内容を詳細画面で確認して明示的に有効化したものだけが、以降の回答生成時に参照されます。検索・閲覧・削除・元会話への遡りも可能です。
ナレッジ本体はローカルの SQLite に保存されます。ただし、回答生成時に再利用対象となったナレッジのタイトル・要約は、プロンプトの一部として選択中のAI接続先へ送信されます。

---

## 技術構成

| 領域 | 技術 |
|------|------|
| 拡張機能ホスト | TypeScript / VS Code Extension API |
| UI | React / WebviewView |
| AI 呼び出し | VS Code Language Model API (GitHub Copilot) / LM Studio / Ollama / OrcaRouter |
| ローカルストレージ | SQLite (sql.js) |
| ビルド | esbuild / TypeScript Compiler |

### ディレクトリ構成

```
src/
├── extension.ts                   # 拡張機能エントリポイント
├── application/
│   ├── NavigatorController.ts     # 画面状態・ユースケース制御
│   └── SessionStore.ts            # セッション状態管理
├── services/                      # AI呼び出し・文脈収集・ナレッジ等
├── shared/
│   ├── types.ts                   # 共有型定義
│   └── messages.ts                # Webview メッセージ定義
└── views/
    ├── NavigatorViewProvider.ts   # WebviewView プロバイダー
    ├── screens/                   # 各画面コンポーネント (s01〜s08)
    └── webview/                   # Webview エントリ・状態管理
```

---

## 前提条件

- **VS Code Desktop** 1.99 以上（`vscode.dev` 等の Web 版は非対応）
- GitHub Copilot を利用する場合は、VS Code で GitHub にサインインし、Copilot の AI 機能を有効にしていること
  - [Copilot Free](https://docs.github.com/en/copilot/concepts/billing/individual-plans) でも月次上限の範囲で利用できます
  - 認証済みの学生は [Copilot Student](https://docs.github.com/en/copilot/how-tos/copilot-on-github/set-up-copilot/enable-copilot/set-up-for-students) を無料で利用できます
- LM Studio を利用する場合は、LM Studio と対象モデルをローカルで起動していること
- OrcaRouter を利用する場合は、[OrcaRouterの紹介リンク](https://www.orcarouter.ai/ref/ref_ca9caab6221888bc490e)から発行した `sk-orca-` 形式のAPIキー
- Node.js **22.23.4 以上の 22 系 / 24.22.1 以上の 24 系 / 26.12.1 以上の 26 系** と npm（開発・ビルド用。推奨は `.nvmrc` の **24.22.1**）

2026-10-21 の [Node.js セキュリティ更新](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)を反映しています。CI は各系列の上記バージョンで検証します。`package.json` の `engines.node` は未対応バージョンに対して npm の警告を表示しますが、Node.js 自体を更新するものではありません。

拡張機能は **VS Code に内蔵された Node.js** で動作します。開発用 Node.js の更新に加えて、VS Code も修正版ランタイムを含むリリースへ更新してください。ターミナルの `node -v` だけでは、拡張機能ホスト側の修正状況は確認できません。

---

## セットアップと起動

### 依存パッケージのインストール

先に `node -v` で上記の修正版以降であることを確認してください。nvm を利用する場合は `.nvmrc` のバージョンをインストールして選択します（Windows の nvm-windows では `nvm install 24.22.1` / `nvm use 24.22.1`）。

```bash
npm ci
```

### ビルドして拡張機能を起動（F5）

```bash
npm run compile
```

ビルド完了後、VS Code で **F5** キーを押すか、実行とデバッグパネルから **Run Extension** を選択します。  
新しい Extension Development Host ウィンドウが起動し、アクティビティバーに NaviCom アイコンが表示されます。

> **GitHub Copilot を使うときは、F5 ではなく Ctrl+F5（デバッグなしで実行）で起動してください。**
> VS Code 1.151.0 / Copilot Chat 0.79.0 では、デバッガーを付けると Copilot が応答せず、「Copilot の接続確認がタイムアウトしました」と表示されます（2026-12-17 に Windows で確認）。待ち時間の設定を延ばしても解消しません。**Watch Extension** を使う場合も同じです。Ctrl+F5 ではブレークポイントは使えません。

### ウォッチモードでの開発

TypeScript の変更を都度コンパイルする場合は、2つのターミナルでそれぞれ起動します。

```bash
# ターミナル1: 拡張機能ホスト
npm run watch

# ターミナル2: Webview
npm run watch:webview
```

その後、実行とデバッグパネルから **Watch Extension** を選択して起動します。

### 初回接続

拡張機能を起動したら、サイドバーの NaviCom パネルを開き、使用する接続先を選びます。

- **Copilot に接続**: GitHub Copilot の認可ダイアログを許可します。
- **ローカル LLM に接続**: LM Studioでモデルをロードし、ローカルサーバーへ接続します。
- **OrcaRouter に接続**: APIキー未設定の場合は設定画面へ移動し、キー入力の案内を表示します。

### OrcaRouterの設定

1. 設定画面の「接続先」で **OrcaRouter** を選択します。
2. `sk-orca-` で始まるAPIキーを入力し、「キーを保存」を押します。保存後、モデル一覧が自動取得されます。
3. APIキー保存後に表示されるモデルから、初回の無課金動作確認には **Free Router (`orcarouter/free`)** を選択します。
4. 必要に応じて「モデル一覧を更新」で最新のテキストモデルを再取得します。
5. モデルを変更した場合は画面下部の「保存」を、変更していない場合は「OrcaRouterに接続」を押します。

APIキーはVS CodeのSecretStorageへ保存され、設定データや会話履歴には書き込まれません。保存済みキーの値は設定画面へ再表示されず、推論時にはSecretStorageから最新のキーを取得します。`orcarouter/free` は無料容量だけを利用し、容量がない場合も有料モデルへ自動移行しません。

### OrcaRouter利用時のデータ送信

OrcaRouterを選択すると、回答生成やナレッジ作成に使うプロンプトがOrcaRouterと選択された上流モデル事業者へ送信されます。会話タイトルはローカルで生成し、同じ相談での手動の質問には送信可能な会話メモリも付け足します。自動助言には会話メモリを含めません。プロンプトには、処理に応じて次の情報が含まれます。

- 現在の質問、追加コンテキスト（ナレッジ作成時のみ対象回答の周辺メッセージ）
- 送信対象のコード断片、診断情報、ファイル名、ディレクトリ構造、関連シンボル、直近の編集情報
- 再利用する個人ナレッジのタイトル・要約と、評価理由からローカル生成した定型フィードバック傾向

フィードバック処理によって、任意の補足コメントや回答抜粋を追加送信することはありません。保護済みまたは追加の除外パターンに一致するファイル本文は送信対象から除外されます。APIキーはプロンプトに含めず、VS CodeのSecretStorageからOrcaRouterへの認証にだけ使用します。利用前に[OrcaRouterのData Handling](https://docs.orcarouter.ai/operations/data-handling)と、利用する上流モデル事業者の規約を確認してください。

### OrcaRouterのGuardrail／Firewall

NaviComはOrcaRouterのGuardrail／Firewallを自動的に有効化・設定しません。[GuardrailをAPIキーへ適用](https://docs.orcarouter.ai/security/guardrails/attach-to-key)するか、OrcaRouter側でワークスペース既定のポリシーを設定した場合に、プロンプトや応答が検査されます。ポリシー未設定の状態で、NaviComから同じ推論エンドポイントを使うだけでは自動適用されません。

現在のNaviCom連携は通常のChat Completionsとしてテキストだけを送り、ツール定義やツール呼び出しを送信・実行しません。このため、[Agent Firewall](https://docs.orcarouter.ai/security/concepts/guardrails-vs-firewall)のツール実行制御は現在の連携経路では利用しません。Guardrailにより個別のリクエストが拒否された場合は、その旨を表示し、OrcaRouterとの接続自体は維持します。

### OrcaRouterの料金表示

応答の `usage.cost_usd` は「応答時点の記録料金」として表示します。この値は応答生成時に計算された情報であり、確定請求額とは限りません。確定した請求情報はOrcaRouter側の利用履歴、または[`GET /v1/generation`](https://docs.orcarouter.ai/operations/per-request-cost)で確認してください。`usage.cost_usd` がない応答や過去データは、NaviComの参考料金概算を表示します。

学習プロファイルの「学習支援の履歴と頻度調整」は既定オフです。有効にすると比較への反応で提案間隔を調整し、解決したつまずきを本文・パスなしでローカル保存します。設定から集計（繰り返し発生した診断コードを含む）を確認・削除できます（[仕様](docs/21-learning-history.md)）。

## 実装ドキュメント

プロバイダーごとの接続・モデル選択・推論・設定・制約は [AIプロバイダーの実装](docs/provider/README.md) にまとめています。

- [LM Studio](docs/provider/lm-studio.md)
- [Ollama](docs/provider/ollama.md)
- [GitHub Copilot](docs/provider/github-copilot.md)
- [OrcaRouter](docs/provider/orca-router.md)

常時モードの役割選択・観測情報・古い回答の抑止は [自動助言のフォーカス判定](docs/15-automatic-guidance-focus.md) を参照してください。

機能設計書は `docs/01`〜`docs/15` の連番で管理し、プロバイダー文書は `docs/provider` に分離しています。

## プライバシーとライセンス

[Privacy Policy](PRIVACY.md) / [License](LICENSE)

## 商標について

GitHubおよびGitHub CopilotはGitHub, Inc.の商標です。LM StudioはElement Labs, Inc.の商標です。OrcaRouterは各権利者に帰属する商標です。NaviComはこれら各社が開発、承認、後援する公式製品ではありません。プロバイダーのブランドアセットは、対応する接続先を識別する目的に限って使用しています。

### Ollama

Ollamaはユーザー自身でインストール・起動し、使用するモデルを事前にインストールしてください。
接続画面または設定画面で **Ollama** を選択すると、`GET /api/tags` からインストール済みモデルを取得します。
設定画面で接続先URL（既定: `http://localhost:11434`）とモデルを選び、設定を保存してください。
別ホスト・ポートのHTTP(S)ルートURLも指定できます。指定先へコードのコンテキストが送信されます。
設定はワークスペースごとに保存され、VS Codeの再起動後にも復元されます。
モデルを追加・削除した場合は「モデル一覧を更新」を使用してください。保存済みモデルが削除されていた場合は選び直します。

NaviComはOllamaのHTTP APIのみを使用し、プロセスの起動・終了、モデルのダウンロードは行いません。
別プロバイダーへの切り替え成功時、最後に生成で使用したモデルへ `POST /api/generate`（`keep_alive: 0`）を送信します。
アンロードは最大2秒のbest-effortで、失敗しても切り替えは継続し、Extension Hostログに記録します。
終了時は終了処理を遅らせないためアンロードを行わず、Ollama側の保持時間に従います。

生成はLM Studioと共通のOpenAI互換Chat Completions処理を利用します。
現行NaviComのLM Studioと同様、回答は生成完了後に表示します（逐次ストリーミング表示は未対応）。
system prompt・作業中コード・追加コンテキスト・ナレッジ等は通常の生成経路で組み立てます。
会話履歴の保存・再閲覧にも対応しますが、既存仕様どおり過去の会話を毎回の入力に自動追加しません。
