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
- `src/runtime/` ランタイムアダプターのポート、送信プロトコル、再開 spec。`herdr/`
  が最初のアダプター
- `spec/` 形式モデルとリプレイ適合性の fixture、`test/`、`docs/design/`

場所は明示する: タスクストアは `--beads-dir` / `BATON_BEADS_DIR`、ログは `--state-dir` /
`BATON_HOME`（既定 `$HOME/.local/state/baton`）。

## tick と audit

`baton tick` はスクリプトのみで動く（LLM を使わない）。worker セッションごとに、`next`
が返すはずのアクションを求める。それが実行可能（`WAIT`/`STOP` 以外）で、セッションが `idle`
のときだけ、判断 1 つにつき 1 回通知し、アクションログに `delivery`
イベントを残す。あわせて停滞の起点（`stall` イベント、要件 R6）を記録し、続けて audit
をカーソルから実行する。`notify`/`state` には実行環境アダプタが要る。アダプタの無いビルドでは `tick`
は実行を拒否する。

`baton audit` は各セッションの Claude Code
のトランスクリプトをカーソル（`audit-cursor.json`）から読み、状態ディレクトリの `audit.jsonl`
に追記する。記録するのは、人のターン（ハーネスの挿入でも、配信記録とテキストのハッシュで一致するものでもない
user
ターン）と、発行済みアクションのどれにも一致しない状態変更コマンド（R10a）。検出するだけで、何もブロックしない。`src/report/metrics.ts`
に R3、R6、R10、R13、R14、R15 の純粋な計算がある。記録が足りないときは `unknown`
を返し、合格とは数えない。

**脅威モデル。** audit が検出するのは、通常の agent の作業での誤りである。agent
がわざと回避する場合には耐えられず、セキュリティの境界として頼ってはならない。

## ランタイムポート

`src/runtime/port.ts` が、コアがランタイムについて知る唯一のものである。操作は `create`、`send`、
`state`、`resume`、`stop`、`notify`。結果は閉じた集合（`delivered | busy_timeout | dialog | gone`）、
状態も同様（`absent | starting | idle | working | dialog | exited | unknown`）。`src/core`、
`src/store`、`src/log`、`src/cli` は具体的なアダプターを import しない。

- `send.ts`: 全アダプター共通の送信プロトコル。`state` が 2 回続けて `idle` のときだけ送り、
  セッションがビジー or `unknown` の間は待ち時間を増やしながら再試行し（2 秒、5 秒、15 秒）、
  `dialog` には送らない。sleep は注入するので、テストは待たない。
- `resume.ts`: L6 の記録から起動 spec（cwd、env、model、agent definition）を組み立てる。
  新しいセッションの env は、記録の env に現在のプロセスの `PATH` と `HOME` を足したものだけ。
  エラーには env のキー名だけを出し、値は出さない。
- `herdr/`: `herdr` CLI を、差し替え可能なコマンド実行関数経由で呼ぶ Herdr アダプター。 テストは
  `src/runtime/herdr/testdata/` に記録した出力で動く。ハンドルは pane id。L6
  レコードには起動方法も残す。agent セッションの agent が終了していれば `exited`
  を返し、シェルへ文字を打ち込まない。`stop` はアダプターが作ったと記録された handle だけを閉じる。

英語版（正本）: [README.md](README.md)
