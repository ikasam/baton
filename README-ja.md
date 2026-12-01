# baton

コーディングエージェントのセッションを動かすオーケストレーションを、ゼロから作り直すリポジトリ（skills
リポジトリの `herdr-tab-orchestration` skill の後継）。

考え方: エージェントは次に何をするかを判断しない。決定的なスクリプトが今の状態を読み、次の一手を 1
つだけ印字する。エージェントはそれを実行し、結果を報告する。どうしても判断が要る場面は、エージェントに任せず、スクリプトが決まった行き先（別の決定的な規則、速い
yes/no 判定器、人のゲート）へ回す。

セッションの実行環境は差し替えられる: 中核は特定のターミナルマルチプレクサを前提にしない。Herdr
は実行環境アダプタの 1 つ。

状態: 設計中。設計書は `docs/design/` にある。子タスク
1（中核、タスクストア、アクションログ、`next`/`done`）は実装済み。

## ビルドとテスト

Deno が必要（CI は 2.9.7 に固定）。

```
deno task check   # 型検査、lint、フォーマット検査
deno task test    # 単体、適合性、（任意で）beads を使うテスト
```

モデルのリプレイ適合性、`decide()`、ログのテストは `bd` も `fslc`
も要らない。ストアとフローのテストは `bd` と使い捨て DB
用のディレクトリが要る。`BATON_TEST_BEADS_ROOT`
を設定し（書き込み権限も付与する）、無ければメッセージを出してスキップする。シェルの `BEADS_DIR`
には触れない。

## 構成

- `src/core/` アクションの種類、`decide()`、タスク遷移関数
- `src/store/` タスクストアのポートと beads 実装
- `src/log/` アクションログ（L1）、セッション記録（L6）
- `src/cli/` `baton` の入口（`next`、`done`、`task start|unblock`）
- `spec/` 形式モデルとリプレイ適合性の fixture、`test/`、`docs/design/`

場所は明示する: タスクストアは `--beads-dir` / `BATON_BEADS_DIR`、ログは `--state-dir` /
`BATON_HOME`（既定 `$HOME/.local/state/baton`）。

英語版（正本）: [README.md](README.md)
