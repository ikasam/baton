# baton

コーディングエージェントのセッションを動かすオーケストレーションを、ゼロから作り直すリポジトリ（skills
リポジトリの `herdr-tab-orchestration` skill の後継）。

考え方: エージェントは次に何をするかを判断しない。決定的なスクリプトが今の状態を読み、次の一手を 1
つだけ印字する。エージェントはそれを実行し、結果を報告する。どうしても判断が要る場面は、エージェントに任せず、スクリプトが決まった行き先（別の決定的な規則、速い
yes/no 判定器、人のゲート）へ回す。

セッションの実行環境は差し替えられる: 中核は特定のターミナルマルチプレクサを前提にしない。Herdr
は実行環境アダプタの 1 つ。

状態: 試験運用中。設計書は `docs/design/`
にある。中核、タスクストア、アクションログ、`next`/`done`、
dispatch、`tick`、`audit`、`report`、request、gate、業務開始と業務終了、一時停止と再開、worker の
rollover、EPIC owner のフローは実装済み。タグ付きリリース（`pilot-N`。`scripts/release.ts`
が作る）が、baton 自身の task で実際の worker を 1 つ動かしている。手順書は `docs/design/pilot.md`。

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
- `src/cli/` `baton` の入口（`next`、`done`、`task start|unblock`、`dispatch`、
  `worker rollover`、`session retire`、`tick`、`audit`、`report`）
- `src/session/` `baton worker rollover` と `baton session retire`（retrospective hook point）
- `src/dispatch/` 純粋な dispatch 判断、使用量スロットリング、通知とプル、`baton dispatch`
- `src/request/` リクエストの状態遷移、ストア、RECEIVE。`src/telemetry/` L7 リーダー。`src/report/`
- `src/runtime/` ランタイムアダプターのポート、送信プロトコル、再開 spec。`herdr/`
  が最初のアダプター
- `spec/` 形式モデルとリプレイ適合性の fixture、`test/`、`docs/design/`（設計書と、試験運用の手順書
  `pilot-ja.md`）
- `scripts/release.ts` は git tag を repo の外に build し、使う release
  を切り替え・戻す（試験運用の固定した release、spec §6 の 3）

場所は明示する: タスクストアは `--beads-dir` / `BATON_BEADS_DIR`、ログは `--state-dir` /
`BATON_HOME`（既定 `$HOME/.local/state/baton`）。

## tick と audit

`baton tick` はスクリプトのみで動く（LLM を使わない）。worker セッションごとに、`next`
が返すはずのアクションを求める。それが実行可能（`WAIT`/`STOP` 以外）で、セッションが `idle`
のときだけ、判断 1 つにつき 1 回通知し、アクションログに `delivery`
イベントを残す。あわせて停滞の起点（`stall` イベント、要件 R6）を記録し、続けて audit
をカーソルから実行する。`notify`/`state` には実行環境アダプタが要る。アダプタの無いビルドでは `tick`
は実行を拒否する。

`baton audit` は L6 の登録簿にあるすべての session（orchestrator も）を監査する。自分で登録する
session（orchestrator の `next`）は、Claude Code が自分のプロセスに付けた
id（`CLAUDE_CODE_SESSION_ID`。 baton が付けた `CLAUDE_SESSION_ID` があればそちら）を記録し、audit
はそれで transcript を探す。この変数を読むのは orchestrator 自身の `next` だけ（呼び出し元が
orchestrator だと分かるのはそこだけ）。同じ名前の後の `next` が別の id（`/clear` や再起動のあと）で
来たら、自己登録した記録の id を置き換える。transcript が見つからない登録済み session は `missing`
に載り、飛ばされることはない。

`tick` は毎回 L4 の記録も書く。登録済みの session（worker も orchestrator も）ごとに `runtime`
イベント `{session, state, at}` を 1 件、その tick の最初に（並列に、1
件ごとに時間を区切って）読んだ adapter の state で書く。通知の判断は、直前に読み直した state
で行う。 読まなかった session は `state: "not_read"` と `reason`（L6 が retired / stopped /
retiring、または adapter の handle が無い）を持ち、読み取りに失敗したら理由付きの `unknown`
になる。読めなかったことが黙って消えることはない。handle のある session の state は、判断が `WAIT`
のときも読む（以前はその読み取りを飛ばしていた）。

`next` も呼ばれるたびに、自分の session について同じ記録を書く（読み取りは 5
秒で区切る）。自分で登録した orchestrator には adapter の handle が無い。`next` や `tick`
を呼んだのがその session 自身なら `HERDR_PANE_ID` の pane を読み（保存はしない）、それ以外の handle
の無い記録は `not_read` にする。`unknown` の理由の末尾には、adapter
が分かるときは読めなかった原因が付く。

install した release（`scripts/release.ts`）は、bootstrap prompt と印字するすべての行で
`<root>/bin/baton` を絶対パスで示すので、session の PATH に `baton` が無くてもよい。

`baton audit` は各セッションの Claude Code
のトランスクリプトをカーソル（`audit-cursor.json`）から読み、状態ディレクトリの `audit.jsonl`
に追記する。記録するのは、人のターン（ハーネスの挿入でも、配信記録とテキストのハッシュで一致するものでもない
user ターン）と、発行済みアクションのどれにも一致しない状態変更コマンド（R10a）。そのセッションの
sub-agent
のファイル（`<.jsonl を除いた transcript のパス>/subagents/`）にあるツール呼び出しもセッションのものとして数え、読めなかった部分があれば
R10 は `unknown` になる。検出するだけで、何もブロックしない。`src/report/metrics.ts` に
R3、R6、R10、R13、R14、R15 の純粋な計算がある。記録が足りないときは `unknown`
を返し、合格とは数えない。

**脅威モデル。** audit が検出するのは、通常の agent の作業での誤りである。agent
がわざと回避する場合には耐えられず、セキュリティの境界として頼ってはならない。

## リクエスト、RECEIVE、report

リクエスト（spec 3.2）は、ラベル `request` の beads タスクで、`RECEIVE`
アクションだけが作る。元の受け入れ基準と期限は固定メタデータ（`request_criteria`、`request_due`）で、ストアは後からの書き込みをすべて拒否する（`rejected -> planned`
でも同じ）。`RECEIVE` が作っていない request ラベルのタスクは無効として読まれ、書き込まない。状態は
`request_state` で、`applyRequest`（`src/request/request.ts`、`spec/request.fsl` の 1:1
移植）だけが動かす。`fslc conformance`
のベクタ（`spec/results/request-conformance-d12.json.gz`）で照合する。再生成は
`deno task conformance:gen spec/request.fsl 12`。

RECEIVE のあと、`baton request plan <request> <task>... --session <name> --beads-dir <dir>`
は、リクエストを担うタスクに紐付けを書き（各タスクの `request_ref`。紐付いたタスクの下の子も担う）、
`received -> planned`
に進める。別のリクエストに属する（自分の紐付けも、祖先から引き継いだものも）タスク、リクエストやゲート、閉じたタスクは、何も書く前に拒否する（実行するセッションは
baton は確かめない。オーケストレーターが行う）。 その後は `next` と `tick`
が、紐付いたタスクの子も含め、タスクの状態だけでリクエストを進める。紐付いたタスクの 1 つが `open`
を過ぎて閉じていなければ `planned -> working`、すべて閉じたら `working -> awaiting_acceptance`
である。どの遷移も L1 の `exec`
記録（`request_planned`、`request_step`）になり、リクエストを持つタスクについて `next`
が出すアクションは `request` にリクエスト id を持つ。

`baton request accept|reject <request> --by <actor> --session <name> --beads-dir <dir>`
は、受け入れ待ちのリクエストを決める。本物のリクエストを決められるのはユーザーの actor
だけである（`--user-actor`、または `dispatch-policy.json` の `userActors`）。基準が
`TEST REQUEST, not
from the user:` で始まるリクエストは、`--by orchestrator --test`
でも決められる。この場合はユーザーの判断ではないと記録し、R1・R2・R8
から外す。拒否も含め、試みはすべて L1 の `exec`
記録（`request_decided`）になる。`baton request withdraw <request> --by <actor> --session <name>
--beads-dir <dir>`
は、受け入れ済みのリクエストをユーザーが差し戻す（決められる actor は accept
と同じ）。`accepted → rejected` に進め、却下 1 回として数え、リクエストの task を open に戻し、先の
accept は L1 に残す。却下されたリクエストは、新しい作業を指して `baton request plan` を実行すると
`rejected -> planned` に戻る。

`baton next --as orchestrator --session <name>`
は、どのアクションも参照していない最初の人のターン（`audit.jsonl` から）に対して `RECEIVE` を 1
回だけ発行する。agent はターンを分類して `baton done <id> --result <token>`
で報告する。`new_request --criteria <text> --due <ゾーン付き RFC 3339>` はリクエストを作る（file
不要。`--file <JSON>` も使える）。`away` / `pause` / `day_end` は day machine
を開始する（次の節。lifecycle 記録は E1
のステップが書く。記録は独立した複数の停止理由を持てる。`day_end` 中の `away` は拒否する）。`return`
は、フェーズが `away` のとき return machine を開始する（S2-S6、そのあと
`running`。下の「業務開始と復帰」。E1-E4 の途中や業務開始中は拒否し、他のフェーズでは machine
の外にある `away` 記録を外す従来の効果のまま）。`away` / `day_end` の停止中でも、orchestrator
では停止より先に `RECEIVE` を出す（利用者の `return` を受け取れるようにするため。worker
の順序は変えない）。ターンごとに 1 回ずつ出る。`answer:<gate>` / `comment:<task>`
は参照を記録するだけ（`answer:<gate>` は gate も閉じる。次の節）。`other`
は記録（`receive_other`）し、次の orchestrator の `next` が前例の検索か
`ASK`（次の節）で片付ける。`baton other-handled <turn> --session <name>` で保留中の `other`
のターンを手で解決できる。orchestrator がすでに自分で処理したターン（中断・再開のような skill
command、チャットで答えた質問）は、`other` で報告したあと、次の `baton next` の前に `other-handled`
で記録する。そうすれば ASK は出ない（RECEIVE の文面にもこの案内がある）。繰り返す skill command
は、ルールでも片付けられる。`<state-dir>/dispatch-policy.json` の `handledCommands` にその command
を書く（例: `["/herdr-tab-orchestration"]`）と、`baton audit` は、ちょうど `<command> <語>`
だけのターン（語は文字・数字・`_`・`-` だけ）の `human_turn` に `command` と `arg` を記録する。
それ以外の文が付いたターンや、リストにない command のターンは、text hash だけを残し、本文は何も
保存しない。前例の検索は `{command, arg}` を先に、`{text_hash}` を後に引き、そのターンの ASK は
`{command, arg}` のキーを持つので、その review が書くルールが次の繰り返しも片付ける。`due` は
タイムゾーン明示の RFC 3339 のみ。どのトークンも L1（`receive_class`）に残る。

## gate、ASK、RULE_REVIEW

コードが決められない判断は spec 3.5 の梯子（ルールストア、Jev、LLM 判断、人の
gate。下の「シーンと梯子」を参照）を下りる。orchestrator の順序は **RECEIVE > 停止 > RULE_REVIEW >
JUDGE > ASK > DISPATCH > WAIT**。

- **前例の検索。** 保留中の `other` のターンについて、`next`
  はシーンをルールストア（`<state dir>/rules.json`。キー = 判断の種類とシーンの
  sha256、完全一致のみ）で引き、当たりでも外れでも必ず `precedent`
  イベントを残す。当たりならターンは片付き（ルール id 付きの `receive_other_handled` exec）、gate
  は作らない。外れなら `ASK` を出す。ルールストアが読めないときは `WAIT rule_store_unavailable`
  で、外れとは扱わない。
- **ASK。** agent が `{decide, why, effects[2], recommend}` を書き、
  `baton done <id> --result filled --file <gate.json>` で報告する。baton は gate
  テンプレートで検証してから gate を作る。gate は、ラベル `gate` を持ち `needs-reply`
  で利用者が保持する beads タスクで、メタデータは
  `gate_template`、`gate_key`、`gate_options`（`A`、`B`）、`gate_created_by`（`ASK:<action id>`）、`gate_state`。ASK
  の action id ごとに gate は 1 つで、再試行しても 2 つ目は作らない。gate が open の間、orchestrator
  には `WAIT gate:<id>` が返る。
- **回答。** 利用者は固定のトークンでチャットに答え、agent がそのターンを
  `baton done <id> --result answer:<gate> --answer <token>` と分類する。baton はトークンで gate
  を閉じ（`gate_closed` イベント、source `baton`）、参照を記録する。gate の選択肢にないトークンでは
  gate も RECEIVE も open のまま。承認 gate では受理トークンを gate に 1
  回だけコメントし、それ以外の gate では返答を `comment:<gate>` と分類する。
- **RULE_REVIEW。** 回答のたび（baton の外で閉じられた gate も同じ）、次のアクションは
  `RULE_REVIEW gate:<id>`。保留中は新しい ASK を始めない（RECEIVE と lifecycle
  の停止は引き続き出る）。
  `baton done <id> --result rule --file <review.json>`（`{condition, scope, exceptions, outcome, reason}`）は、レビューを
  gate に 1
  件のコメントとして投稿し、ルールを書く（`source: gate`。同じキーの有効なルールは明示的に置き換える）。`--result no_rule [--file {reason}]`
  はレビューを投稿し、ルールは書かない。`rules.json` を書くのは RULE_REVIEW
  の結果だけ（原子的な置換、ロック下。壊れたファイルはエラーで、空のストアとは読まない）。保留レビューの定義は
  `src/core/review.ts` にあり、report も同じものを使う。
- **制限。** baton の外での gate の close（`bd close`）は次の `next`（または
  `tick`）で気づき、source `external`、トークン `unknown` の `gate_closed` を記録する。idle の
  orchestrator をそのために起こす仕組みは無い。

## シーンと梯子

どの部品も、**シーン** を記録して梯子に判断を渡せる。L1 イベント
`{type: "scene", id, session, kind, scene, facts, answers, jev_map?, at}` を `ActionLog.scene()`
で書く（id ごとに冪等。種類表が要る検査は `src/request/scene.ts` の `recordScene()` が足す）。`kind`
は判断の種類名（`src/rules/kinds.ts`。未知は Irreversible）、`scene`
は種類と合わせて前例キーを作る平坦な固定フィールド、`facts`
は短い断片（長さ上限あり、ローカルパスや秘密は不可）、`answers` は閉じた回答集合（2〜8
個のトークン。`none_of_these`、`superseded`、`precedent_hit`、`question` は予約語。承認の種類は
`approve`、`reject` ちょうど）。`jev_map: {yes, no}` は Jev の yes / no
が指す回答を決める。このビルドの生産者は tick の画面ラベル付けだけ。

- **シーンは未ルーティング** で始まり、`scene_routed {scene, by: rule|jev|llm|gate, outcome?}`
  イベント、回答集合内の答えを持つ done の `WORK judge`、done の ASK のどれかができるまで続く。
  `none_of_these` で閉じた judge はルーティングしない（gate に進む）。
- **`next --as orchestrator`** はそのセッションの未ルーティングのシーンを古い順に
  `src/rules/ladder.ts` で処理する。これは検証済みモデル（`src/core/routing.ts`）を 1
  段ずつ動かし、不変条件を実行時に確かめる（拒否された段は gate に倒す）。ルールストア（`precedent`
  を必ず記録。当たりが決める。ただし outcome が回答集合内のときだけ）→ Approval の種類:
  このビルドに許可リストは無いので gate → Irreversible と未知の種類: gate → Jev
  が有効（`jev.json`）で `jev_map` が正しい LowRisk: yes / no が決める（`jev`
  イベント。レビューなし）、pass は judge → Reversible か Jev オフ: judge。ルールか Jev
  が片付けたシーンはアクション不要で、アクションが要る最初のシーンがそれを出す。つまり 1 回の `next`
  が出すアクションは高々 1 つ。
- **`jev.json`**（`<state dir>/jev.json`）:
  `{enabled, profile: "personal"|"work", workApproved, kinds: {<kind>: {lower, upper}}}`。無い・壊れている場合はオフ。`work`
  は承認されるまでオフ。尋ねるのは LowRisk
  の種類だけ（種類表の全種類をテストで確認）。既定のアダプタは常に `unavailable` を返す。
- **WORK judge。** `WORK <scene id>`（detail `judge`）。facts
  と閉じた回答集合が表示され、発行イベントには `refs: ["key:<sha256>"]` が付く（R10(b)
  が読む）。`baton done <id> --result <answer>` は gate
  ロック下で前提を再確認する（シーンが未ルーティング、レビューが保留でない、ルールストアをもう一度引く:
  その間に書かれたルールがあればシーンはそれで片付き、judge は `precedent_hit` で閉じる）。先に意図
  （`scene judged <scene> <answer>`）を記録し、次に `llm` の
  `scene_routed`、最後にアクションを閉じる。再試行で言える答えは確定済みの答えだけ。`none_of_these`
  はシーンを gate へ回す（選択肢 A、B、… がシーンの回答を順に表す ASK。gate
  の前に前例をもう一度引く）。open の judge は RECEIVE
  や停止を止めず、タスクストアでは確認しない。再提示の前にルールストアをもう一度引く。
- **判断の RULE_REVIEW。** 判断のあとの次のアクションは `RULE_REVIEW judge:<WORK id>`。`rule`
  の結果は `llm_judgment` のソースで、シーンの種類とキーのルールを書く（outcome
  はシーンの回答のどれか。レビューの文面は L1 に残す。投稿先のタスクが無いため）。gate
  のレビューと同じ流れが両方を扱う。
- **通知。** tick は保留中の judge のために idle の orchestrator
  を読み取り専用で起こす（予測であり、ルーティング・検索・Jev 呼び出しは書かない）。R14
  のスナップショットには未ルーティングのシーンと期限の来た judge
  が入る。ルールストアが読めないときは `WAIT rule_store_unavailable`。
- **このビルドに無いもの:** 本物の Jev アダプタ（ポートはインターフェースで、アダプタは skills
  リポジトリの仕事）、承認の許可リスト、画面ラベル付け以外のシーン生産者、Jev の精度サンプル（spec
  3.5: 独立した評価者の仕事）。

## report

`baton report --state-dir <dir> [--beads-dir <dir>] [--telemetry <file>] [--supplied <json>] [--l3-events <json> | --user-actor <name> ...] [--since <RFC 3339>] [--container-epic <id> ...] [--beads-events <file>] [--unrecorded-support <epic>=<n> ...]`
は R1-R16 を `{id, requirement, value, evidence}` で出す（JSON
のあと短い表）。判定はしない。値と根拠を出し、評価者が決める。観測していない・渡されていないものは
`unknown`（合格とは数えない）。R2・R3・R15 は利用者が書いた L3
イベントそのもの（`--l3-events`。評価者か `bd` export が渡す `{id, at, kind, task, request?}` の
JSON 配列）を必要とする。真偽値での申告（`--supplied` の `l3UserEventsObserved`）は拒否する。
ファイルの代わりに `--beads-dir` と `--user-actor <名前>`（複数可）を渡すと、report が beads の
events journal（`bd events export`）から自分で読む。actor が指定した user の行は
`{id: journal-<seq>, at, kind: <op>, task}`（request への紐付けは無し）になる。user の actor
を指定しなければ event は 0 件になる。`create` は介入ではないので飛ばす。journal
が読めない、指定した actor の行が journal に 1
件も無い（名前の打ち間違い、または保持期間で消えた）、指定した actor
の行が読めない、のいずれかなら警告を出して「観測していない」のままにする（R2・R3・R15 は
`unknown`）。`--l3-events` と `--user-actor` の併用、空の名前は使い方の誤りになる。 journal は
replica ごとで、bd の保持期間（既定は 7 日または 10 万行）に縛られるので、それより古い user の event
はそこに無い。R15 は、その task について次に発行された action が `refs` に event の id
を載せているときだけ「見た」と数える。そのため `baton next` が自分でその id を書く。user の actor
を指定し（`--user-actor <名前>`、複数可。または `<state-dir>/dispatch-policy.json` の
`userActors`）、 `--beads-dir` があるとき、task を持つ action を発行するたびに、その task の user の
journal event（現在まで）のうち、前の action がまだ載せていないものの id を `refs` に載せる。task
を持つ action 1 件につき `bd events export` を 1 回呼ぶ。actor
を指定しなければ何も読まず何も書かない。journal が読めなければ警告を出し、action はその id
なしで発行する（R15 はそれらを unreferenced と言う）。`next` の `--user-actor` が `--beads-dir`
なし、空の名前、前後に空白のある名前のときは使い方の誤り。R15 はその event を、その task に event
のあと最初に発行された action（`next` が載せる先）で確かめ、所有者が別の task で次に出した action
では確かめない。`--l3-events` も `--user-actor` も無く `--beads-dir` があるとき、`report` も policy
ファイルの同じ `userActors` を使う。journal に request への紐付けは無いので、書くのは task
の一致だけ。`--since <ゾーン付きの RFC 3339>` は観測の開始で、評価者が決める（既定値は無く、指定しな
ければ全ての入力を数える）。これより前の human turn と user の L3 event は、以前に始まった request
に紐付くものも含めて R3 に数えず、R15 でも未処理とせず、未解決の `other` の turn
も未処理としない（ちょうどその時刻の入力は数える。request を始める turn は残る）。R2・R3・R15 の
`outsideObservation`
に一覧で残すので、隠れない（観測の開始前にユーザーが閉じた、試験運用自身の承認ゲートはこれにあたる）。
`since` の時刻以降の user の event のうち、どの request にも属さない task
のものは、紐付かないまま評価者に渡す。 journal に request
への紐付けは無く、そのための照合規則も足さない。waiting_human の entry は時刻を持たない request
の状態なので、窓では外さない。coverage と他の行は記録の全体を読む。
`--manual-session <id>`（繰り返し可。評価者が名指す。既定値なし）は、cutover 前の pilot の
orchestrator など、手で運転している session を名指す。その session の off-table の command と
unclassified の command は R10 (a) に数えず、名前と件数を `outsideAutomation` に残す（audit
は引き続きその session を読むので coverage は変わらず、R10 (b) も変わらない）。cutover 後は、この
flag を渡さなくなる。`--gate-wait <gate-id>,<start>[,<end>]`（繰り返し可。評価者が名指す。既定値
なし。`end` を省くと、そのゲートはまだ開いている）は、人のゲートを待っていた時間を R6 の stall
から外し、gate id と外した時間を `excludedHumanGateWaits` に残す。usage の保留を待っていた時間は
名指さず、そのまま数える。R11 (3) は、orchestrator の支援の action を EPIC あたり、EPIC の全期間で 3
回以下とする（`--since` で窓を切らない）。数えるのは配車、担当の交代、worker のための task 作成、
担当へのコメントで、PLAN と baton の notify は一覧に出すが数えない（spec の実装メモ）。task は、
worker が一度でも持った一番上の EPIC に数える。`--beads-events` は `bd events export` の NDJSON を
受け取る。完全なものが無ければ R11 (3) は `unknown`。`--unrecorded-support <epic>=<n>` は、記録に
無い支援の申告である。渡すのは評価者だけで、transcript の証拠を添える。orchestrator が自分を採点する
ために渡してはならない。申告が無ければ、持たれた EPIC は上限未満でも `unknown` のままになる。
`--container-epic <id>`（繰り返し可）は、task を入れるだけの容れ物の EPIC を名指しする。worker
が一度も持っていない場合に限り、外して件数とともに一覧に出す（目標 sk-w6pc は worker に任せた EPIC
が対象。spec の実装メモ）。不正な `--supplied` の値、読んでいない request タスク、ストアと L1 の
`RECEIVE new_request` の不一致、部分的な telemetry は `unknown` になる。R12 は
`<state-dir>/policy.json` が `{"orchestrator_midday_rollover":"prohibited"}` のときだけ `n/a`
（ファイルがなければ `unknown`）。`--telemetry` はローカルの OpenTelemetry collector
が書いたファイルを読む（L7。設定例は `src/telemetry/otelcol.example.yaml`。baton は collector
を起動しない）。R4 は `precedent` と `exec gate open` を読む。検索が当たりだったのに開いた
gate、またはそのキーの有効なルールが既にあったのに開いた gate は `fail`。検索の記録が無い gate
や、読めないルールストアは `unknown`。R5 は `gate_closed` と回答の参照を読み、それぞれに `rule` か
`no_rule` で done になった RULE_REVIEW を求める（まだ done でなければ `unknown`、飛ばされていれば
`fail`）。report はルール一覧を `ReportInput.rules` で受け取る。`baton report` は
`<state dir>/rules.json` を読んで渡す（ファイルが無ければ空のストア）。ルールファイルが読めない
か壊れているときだけ、gate がある R4（と判断がある R10(b)）は `unknown` になる。

## 業務終了と離席（child 7、PR A）

`src/core/lifecycle.ts` は `spec/lifecycle.fsl` の検証済み port で、`src/day/` がそれを駆動する。day
machine の記録は state dir の `day.json`（フェーズ、モード、記録インスタンス id、E3 の期限、worker
ごとの通知済みフラグ、handoff のカーソル）。ファイルが無ければ `running` なので、machine
を起動しないフローは変わらない。読めないファイルがあると orchestrator の `next` は
`WAIT day_state_unreadable` になる（`running` とは決して扱わない）。各ステップは `day.json`
と実際の事実（L6、adapter の状態、L1）を port へ射影し（射影は `src/day/projection.ts`
の冒頭に書いてある）、`applyLifecycle`
が遷移を許したときだけ効果を実行する。拒否されたら何も書かない。

RECEIVE `away` / `day_end` で machine を開始する（`away` は `running` からだけ、`day_end` は
`running` か `away` から。machine が拒否した開始は表示し、失敗した `lifecycle` exec
として記録し、RECEIVE は閉じる）。以後 orchestrator には 1
ステップずつ、`baton day e<n> --record <id>` の `RUN` として渡される（`baton day ...` の行は audit
が自己照合する）。

| ステップ | 内容                                                                                                                                                                                                                                         |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1       | 種別 `<k>` の記録を新しいインスタンス id で書く（`lifecycle.json` に `record` が付く）。置き換えるのは `day_end` / `away` だけで、`quota` は残す                                                                                             |
| E2       | 今 `idle` の worker だけに、記録インスタンスごとに 1 回通知する（同じ記録の下で `STOP <k>` 済みの worker、working / stopped / retired / retiring の worker には通知しない）                                                                  |
| E3       | `baton tick` が駆動する。`absent` の worker は L6 を `stopped` にする。最後のアクションが `STOP <k>` で `idle` の worker は adapter で止めてから `stopped` にする。全員 stopped なら E5（離席は `away`）。E2 から 30 分で E4（clock は注入） |
| E4       | 不在が確認できない worker を REPORT する。L6 はそのまま、handoff に入れる                                                                                                                                                                    |
| E5       | 使用量の読み取りを `usage-samples.jsonl` に追記する（unknown は unknown のまま）                                                                                                                                                             |
| E6       | 全ての未処理項目の `handoff.json`（`{version, items:[{id, kind, ref, next_action, consumed}]}`）を書く。項目種別は閉じた表（`src/day/handoff.ts`）で、消費アクションの無い種別の未処理物があれば E6 は fail closed                           |
| E7       | trigger と collector を止める。`trigger.json` / `collector.json` と、`hooks.json`（`{"trigger_disable": [argv], "collector_stop": [argv]}`）の任意の hook。`not_configured` は明示的に記録する。trigger が止まっている間 `tick` は何もしない |
| E8       | 業務終了を REPORT して `off` へ（実行した session は `STOP day_end` を受け取り、業務開始は新しい session が行う。PR B）                                                                                                                      |

離席は E1-E4 で `away` フェーズに留まる（trigger
は有効のまま）。各ステップは実行時に前提を確認し、効果の前に intent（L1 の
`exec`）を書き、再実行では足りない記録だけを補う（stop、通知、REPORT を 2
回しない）。リトライ後も失敗したステップは REPORT（L1 の `exec` `REPORT day_step_failed ...`、1
回だけ）を記録し、machine はそのステップに留まる。E3 は orchestrator が RUN
しない唯一のステップで、`WAIT
day:e3` が返り、machine が進むと `tick` が起こす。順序は RECEIVE > day
のステップ > 停止 > RULE_REVIEW > JUDGE > ASK > DISPATCH > WAIT なので、自分の `day_end`
記録の下でも orchestrator は E2-E8 を受け取る。`tick` は保留中のステップのために idle の
orchestrator も起こす（machine の状態は入力スナップショットにある）。STOP アクションは
`input.record` を持つ。

## 業務開始・復帰・handoff・rollover フラグ（child 7、PR B）

**入口**（新しい RECEIVE トークンは無い）。業務開始は、フェーズが `off` のときに新しい session
の最初の 書き込み `baton next --as orchestrator --session <name>` が始める（モデルの
`start`）。最後の停止開始 以降にすでに動いた session（業務終了を実行した session は `STOP day_end`
を受け取る）は業務を始めない ので、毎日新しい session 名を使う。最初の `next` が同時に 2 つ来ても S1
は 1 つだけ。開始時に session を L6 に登録する（role `orchestrator`、state `working`、プロセス env
に `CLAUDE_SESSION_ID` があれば `env` に入れる。冪等で、既存の記録の handle・runtime・env
は変えない）。baton はプロセスを起こさない。自己登録した session には adapter の handle
が無く、通知しない。`next --as orchestrator` は、session に記録が無ければ（day machine
が無い試験運用でも）毎回同じ記録を作るので、orchestrator は audit の登録済み session になる。L6 の
`state` は baton が最後に書いた lifecycle の段階で、`next` と `tick` ごとの adapter の状態は L4
である。RECEIVE `return` は、フェーズが `away` のとき復帰を始める（S2-S6、そのあと `running`。S1 と
S7-S10 は飛ばし、handoff は読まない）。復帰が終われば `away` は再び使える。`day.json` の無い新しい
state dir は `running` のまま。

各ステップは orchestrator の `RUN` として `baton day s<n> --record <id>`（S6 は `--worker <id>`、S8
は `--item <id>` が行に付く）。E1-E8 と同じ規律で動く（port が可否を決める、intent
が先、再実行は足りない記録だけ補う、食い違う再実行は確定済みのものを挙げて拒否、gate lock は 1
つ、失敗したステップは REPORT して machine はそこに留まり、`tick` が trigger の停止中でも再試行して
idle の orchestrator を起こす）。

| ステップ | 内容                                                                                                                                                                                                                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1       | 前任の `handoff.json` を読む。読めれば S2、無ければ REPORT して S2。読めない・壊れているものは「無い」ではない。REPORT して machine はそこに留まる                                                                                                                                                           |
| S2       | `day_end` / `away` の記録を外す（停止が完了していてもいなくても。`quota` は残す）。worker ごとの S6 カウンタを戻す                                                                                                                                                                                           |
| S3       | `baton audit` と同じ経路の audit の追い付き。結果は L1 の exec 1 件                                                                                                                                                                                                                                          |
| S4       | 起こす時刻を過ぎた deferred タスクと期限切れのタスク（request を含む）の読み取り専用の一覧を L1 の exec 1 件に記録。ストアが読めなければ REPORT して留まる（`src/day/timed.ts`、`bd` 経由）                                                                                                                  |
| S5       | 使用量を `usage-samples.jsonl` に追記。上限超過なら `throttling in force` を記録（dispatch の throttle は毎回 `usage.json` を読む）。unknown は unknown のまま                                                                                                                                               |
| S6       | 1 アクションにつき worker 1 人。L6 が `stopped` で直前に adapter が `absent` を返す worker は `runtime.resume`。active なのに adapter が `absent` の worker は stopped にして resume（resume 後に再び absent は失敗 1 回）。3 回失敗で REPORT して次へ。L6 が `stopped` でない worker は決して resume しない |
| S7       | `rpend` なら前任 orchestrator の L6 記録を `retired` にして（後任は今の session。baton はプロセスを作らない）`rpend` を消す。無ければ飛ばす                                                                                                                                                                  |
| S8       | handoff の項目を 1 アクション 1 件で消費する。全て消費するまで S9 には進めない                                                                                                                                                                                                                               |
| S9       | trigger と collector を有効にする（`trigger.json` / `collector.json`、任意の `hooks.json` `{"trigger_enable": [argv], "collector_start": [argv]}`。`not_configured` は明示的に記録。hook が失敗したら REPORT して S9 に留まる）                                                                              |
| S10      | 業務開始を REPORT して `running` へ                                                                                                                                                                                                                                                                          |

**handoff の消費。** 閉じた表の各種別は固定の効果を 1
つ持つ。対象を実際の系で再確認し、まだ開いていれば 業務開始 orchestrator
が引き取ったと記録して通常のフローに任せ（開いた gate は `WAIT gate:<id>` のまま、保留中の review
は通常の順序で発行される）、もう開いていなければ解決済みと記録する。どちらも項目を 1
回だけ消費済みにする（`handoff.json` の `consumed`・`outcome`・`consumed_at`。判定は先に L1
に確定し、再実行ではそれに従う）。消費者の無い種別（別バージョンが書いたファイル）は S8 が fail
closed する。S8 は対象に何も変更を加えない。

**rollover フラグ。** `policy.json` の `orchestrator_midday_rollover` は `prohibited` か
`allowed`。ファイルが無い・壊れている・他の値なら、判断では `prohibited`（`baton report` は
`unknown` のまま）。閾値は入力で、
`rollover-evidence.json`（`{"threshold_reached": true|false, "observed_at": "<ISO>"}` または
`{"context_fraction": 0..1, "observed_at": "<ISO>"}`、0.8 以上で到達）を harness
を観測するものが書く。無い・壊れている・15 分より古い場合（と、直近の業務開始・rollover
より前の読み取り: 前の session を見たもの）は unknown で、`rpend` も立てず rollover
もしない。到達したとき（書き込みの `next`、フェーズ `running`、停止なし）、`prohibited` なら `rpend`
を 1 回立て、orchestrator は作業を出し続ける（次の業務開始の S7 が後任を始める）。`allowed` なら
`ROLLOVER` を出し、その行 `baton day rollover --record <id>` が session の L6 記録を retired にして
`running` に戻す（R12 の間隔・回数の制限は適用しない。O2）。

## 中断と再開（bt-yjg）

中断は、日の区切りなしで全部を止める（移動中のネットワーク断や OS 再起動）。handoff も、usage
の記録も、業務終了の報告も、orchestrator の交代もしない。RECEIVE `pause` は `away` と同じように
machine を開始する（`running` からだけ）。E1 は `away` の記録を書くので、worker は `STOP away`
を受け取る。E2-E4 は離席のステップで、E3 / E4 が `away` で終わるところで、中断は E7
を行い（トリガーとコレクターを止める。`hooks.json` の `trigger_disable` / `collector_stop`
を実行する。baton の外にある cron や patrol を止めるのはここ）、フェーズ `Paused`
で終わる。E5、E6、E8 は拒否する。E7 は短いチェックポイントを 1 つ残す（`REPORT pause <record>`）。

RECEIVE `resume` を受け付けるのは `Paused`
のときだけである。中断を始めた日のうちなら再開を始める。S2 が記録を外し、S3-S6
は復帰と同じステップで、S9 がトリガーとコレクターを有効にし（`trigger_enable` / `collector_start` の
hook。cron や patrol をもう一度作るのはここ）、S10 が報告し（`REPORT resume_done`）、`running`
になる。S1、S7、S8 は行わない。別の日（machine の `TZ` のローカルの暦日。中断の `begun_at` と
RECEIVE の日付を比べる）の再開は業務開始で、業務開始は新しい orchestrator session
が始めるので、RECEIVE `resume` はそれを示して拒否し、新しい orchestrator session の最初の書き込み
`next` が始める。`Paused -> S1` で、S1-S10 の全部を行う。中断した日のうちは、新しい session
は日を始めない。`Paused` の間は `return`、`away`、`pause`、`day_end`
を拒否し（先に再開する）、orchestrator は起こされない。OS 再起動後の入口は orchestrator 自身の
session の復元で、そのあとにユーザーの `resume` を受ける。

## worker の rollover、RETIRE、retrospective hook

worker の `next` の順序は、停止、CAN アクション、rollover の述語。context が近い -> `ROLLOVER` 理由
2、何も抱えていない（open なタスクが無い）-> `ROLLOVER` 理由 1、それ以外は `WAIT`。 context
の証拠は入力で、`<state dir>/context/<session id>.json`（`{"threshold_reached":
true|false, "observed_at": "<ISO>"}`
または `{"context_fraction": 0..1, "observed_at": "<ISO>"}`、 0.8 以上で近い）を harness
を観測するものが書く。無い・壊れている・15 分より古い・未来の日付は unknown で、理由 2
にはならない。出す行は `baton worker rollover --session <s> --reason <1|2>`。 前提を確かめ直し、L6
を `rollover_requested` にする（1 回だけ。再実行は何も書かない。別の理由は 拒否）。この状態の worker
は起こされず、dispatch もされない。続いて orchestrator に
`RETIRE`（`baton session retire <id>`）が出る（review、ASK、DISPATCH より前）。L6 `retiring`、
retrospective hook、adapter の stop、L6 `retired` の順で、再実行は止まったところから続く。hook は
`policy.json` の `retrospective_hook`（実行ファイルの絶対パス。`<path> <session id>` として、shell
なし・120 秒で実行）。無ければ「not configured」と記録し、失敗した hook も記録するだけで retire は
止めない。baton 自身は `/retrospective` を実行しない。

`baton session retire <id>` は、1 日の終了をせずに終わった orchestrator
の記録を閉じるのにも使う（手で実行する。 hook も stop も無い）。今の orchestrator
がその作業を引き継ぎ、L6 は `retired` になり、開いた stall は `cleared` で閉じる。`<id>` の最後の
action より後に、生きている別の orchestrator が action を受け取っていなければ拒否する（action
を一度も 受け取っていない `<id>` も拒否する）。`<id>` が始めた 1
日の開始・終了の手順が途中のあいだも拒否する。R15 は引き継いだ時点以降の引き継ぎ先の action
を、持ち主の action として読む。stall がそれまでに 続いた時間は R6 に残る。

## EPIC の担当: PLAN と CLOSE_EPIC（child 8、PR B）

自分のタスクに `epic` 型のタスクを持つ worker が、その epic の担当になる。

- `PLAN <epic>` は、開始済みの epic に子が 1 つも無いときに出る。agent は JSON ファイル
  （`{"children": [{"title", "description", "depends_on": [<前の子の index>], "labels": [..]}]}`。
  子は 1〜20 個、他のキーは不可）を書き、
  `baton done <id> --result filled --file <state dir>/plan-<id>.json` で報告する。不正なファイルは
  問題をすべて列挙して拒否し、アクションは開いたままになる。正しければタスクストアに書く。先に
  intent（plan の hash）を記録し、各子に `baton_plan` metadata の印を付けるので、同じファイルの
  再実行は足りない子だけを作る。同じアクションに別の plan を出すと、記録済みの hash
  を示して拒否する。
- `CLOSE_EPIC <epic>` は、すべての子が closed で、すべての子の PR（子の `external_ref` の GitHub PR
  URL）が merge 済みのときだけ出る。出す行は `baton epic close <epic> --session <s>`。ゲートロックの
  下で再検証し、タスクモデル経由で close し、exec を記録する。再実行しても結果は同じ。PR の状態は
  `gh pr view`（PR port）で読む。読めない状態では epic を close しない。PR が open
  か未読の間、担当は 待つだけ。
- epic を WORK として close することはない。epic への `done --result done` は拒否される。
- `user-feedback` task の WORK は `done <id> --result done --recheck "<見守る内容>"` で close する。
  `--recheck` が無いと close は拒否され、拒否文がこの option を示す。テキストは action log の exec
  record に記録される。

## dispatch、通知、スロットリング

orchestrator の順序は、RECEIVE、day machine のステップ、lifecycle
の停止、`RULE_REVIEW`、`ASK`、`DISPATCH`、`WAIT` の順。`src/dispatch/decide.ts` （純関数）は `next`
1 回につき `DISPATCH` を最大 1
つ出す。対象は、適格なタスクのうち優先度が最も高い（数字が最も小さい。P0
が先頭）もので、同じ優先度なら id 順で最初のもの。優先度が読めないタスクは、beads の既定の P2
として扱う。EPIC
の上限やスロットリングで止まったタスクは飛ばし、この順で次のタスクを選ぶ。適格とは、 担当者のいない
open のタスクで、gate・request・`needs-reply` ラベル付き・blocker 付き・worker が 持っている EPIC
または持ち主が保留にした EPIC（担当者を外し `wake_to`
を設定済み）の子、のいずれでもないもの。宛先は、実行中のタスクが無い idle の worker。なければ新しい
`w-<n>` セッション（既定で同時に生きる worker は 2 つまで）で、モデルはラベル表（`model:opus` など、
既定は `sonnet`）で決める。コンテキストの大きさは入力にしない。状態ディレクトリの
`dispatch-policy.json`（`maxWorkers`、`epicLimit`、`defaultModel`、`modelByLabel`、`cwd`、`epicWindowHours`、`fiveHourLimit`、`scopeLabel`、`containerEpics`）で上書きできる。試験運用の範囲
`scopeLabel`（spec §6 の 3）を指定すると、baton はその label を持つ task だけを扱う。持たない task
は範囲外（`out of scope (no label <x>)`）で、`next`・`baton dispatch`・tick・notify
のどれでも配車の対象にならず、R14 の snapshot にも範囲内の task だけが載る。既定は未指定（すべての
task が範囲内）。plain な label（英数字と `.` `_` `:` `-`、64
文字まで）でない値や、あるのに読めない・解釈できない方針ファイルは、無視ではなく「すべて範囲外」になる。

出力される行は
`baton dispatch <task> --to <session> [--create --model <m> --cwd <dir>]`。まずタスクが
まだキューにあるか確認し（無ければ exit 1 で何も書かない）、注入されたランタイム
（`CliContext.makeRuntime`。既定の実体は `src/cli/runtime_default.ts`
だけで作る）でセッションを作り、 ストア経由でガード付き `bd update` により `handoff` を書き、L6 と
L1 の `dispatch` exec を記録し、worker に通知する。create の後で handoff
が失敗したときは、新しいセッションは登録されたまま idle
で残る。すでにそのセッションへ渡したタスクに再実行しても何も起きない（成功を返す）。どちらのモードでも、
宛先は登録済みで、idle かつ実行中のタスクが無い worker でなければならない（`--create` は L6
に無い名前だけを作る）。`user`・`orchestrator`・worker 以外の名前は拒否し、タスク id
とセッション名は英数字・`.`・`_`・`-` だけを許す。worker
は自分のセッション名とディレクトリを最初のプロンプトでしか知らないので、 create
の結果を見る。プロンプトが届かなかった（`busy_timeout`・`dialog`・`gone`）ときは、失敗を表示して
exit 1 で終わり、タスクは未割り当てのまま、セッションは `planned`
として登録されたまま残る。次の判断は そのセッションへの `--create` 行をもう一度出し、セッションが
idle になってから実行するとプロンプトを再送する。EPIC の全期間で dispatch が 3 回記録された EPIC
には、それ以上 dispatch しない（R11(3)、`epicLimit`。PLAN は数えない。子 EPIC の下の dispatch は、
worker が一度でも持った一番上の EPIC に数える）。超えると `next` は `WAIT epic_dispatch_limit`
を返し、該当する EPIC
を件数とともに名指しする。解除の時刻は表示しない（解除されることはなく、orchestrator
が判断する）。`containerEpics`（id の配列。worker が持たない、task の容れ物）に載せた EPIC
は、代わりに スライディングの時間枠（`epicWindowHours`、24 時間）で数え、`next` は数えている最古の
dispatch が枠から外れる時刻を表示する。`next` は、載せた EPIC 自体を dispatch しない。載せていても
worker が一度でも持った EPIC、載せた EPIC 自体の手作業の `baton dispatch`、`containerEpics` が正しい
id の配列でない場合は、いずれも全期間の上限になる。

worker は、git のユーザー名ではなく自分の session 名で beads に書く。`--create` は新しい tab
の環境に `BEADS_ACTOR=<session>` を設定し（`resume` のために L6 に残る）、`WORK`
の出力は毎回、書き込む `bd` コマンドのすべてに `--actor <session>` を付けるように指示する。
そのため、この変数なしで作られた worker でも同じになる。hook は使わない。

通知とプル: 他のセッションの入力を変える書き込み（dispatch、worker の `done` による close /
block、タスクの unblock）は、持ち主のセッションに 1 回だけ、ベストエフォートで、固定の文
`run baton next` を内容なしで通知する。セッションは `baton next`
で取りに行く。通知は、持ち主の判断が実行可能で、セッションが `idle`
のときだけ送る。そうでなければ記録だけして `baton tick` に任せる。`baton tick` は、`DISPATCH`
が出る状態の登録済み orchestrator にも通知する。`DISPATCH` が開始されないままの orchestrator
には、tick と同じ上限付き再通知（10 分、再送は最大 3 回）を行う。stopped と retired
のセッションは飛ばし、1 人の通知が失敗しても残りは飛ばさない。常駐の監視プロセスは無い。

スロットリングは状態ディレクトリの `usage.json`（`week_share`・`five_hour_share` は
0..1、`observed_at` は ISO 時刻）を読む。週の割合が 0.90 以上（R7）、または 5 時間枠の割合が 0.95
以上（baton の設定で仕様の数値ではない。policy の `fiveHourLimit`）のとき、利用者の直接のリクエスト
由来でない（タスクか祖先にラベル `request` が無い）タスクの新しい dispatch を保留し、`next` は
`WAIT usage_throttled`
を返す。利用者のリクエストは決してスロットルしない。読み取りが無い・不正・古い（15 分超）ときは
`unknown` で、スロットルも dispatch の停止もせず、`next` が `usage: unknown (...)` を表示する。

`next` と `tick` は呼ぶたびに L5 の記録（`type: "usage"`）を `actions.jsonl` に 1 件追記する。読んだ
数値、または `known: false` と理由（`usage.json` が無い・古い・不正）。元が無いことは沈黙ではなく、
見える記録になる。`baton report` の R7 は、評価者が渡した数値があればそれを、無ければ標本のうち最も
高い週の割合を使う。根拠（`l5`）に標本数・既知と unknown の件数と理由・最新の標本を出す。標本が
できるのは `usage.json` を誰か（評価者または後の収集機構）が書いている間だけで、書く者がいなければ
標本はすべて `unknown` で、R7 の週の部分は `unknown` のまま。

`baton usage collect --file <reading>` がその収集機構で、skill の `usage_gate.ts` の `--json`
出力から `usage.json` を書く（session の窓が 5 時間の割合、`week (all models)`
の窓（無ければ最も高いモデル別の週） が週の割合。パーセントは 0..1 の割合にし、`observed_at`
は今の時刻）。使用量をすでに定期的に読んでいる もの、たとえば `usage_gate.ts --json > reading.json`
のあとに `baton usage collect --file reading.json` （`--file /dev/stdin`
も使える）で動かす。どちらかの窓が無い、または値が範囲外の読み取りは何も書かず exit 1 になり、古い
`usage.json` は古くなって `unknown` と読まれる（推測した数値にはならない）。15 分
より長い間隔を空けない: それより古い読み取りは `unknown`。

## ランタイムポート

`src/runtime/port.ts` が、コアがランタイムについて知る唯一のものである。操作は `create`、`send`、
`state`、`resume`、`stop`、`notify`。結果は閉じた集合（`delivered | busy_timeout | dialog | gone`）、
状態も同様（`absent | starting | idle | working | dialog | exited | unknown`）。`src/core`、
`src/store`、`src/log`、`src/cli` は具体的なアダプターを import しない（組み立て用の
`src/cli/runtime_default.ts` だけが例外）。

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
