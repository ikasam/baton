英語版（正本）: [spec.md](spec.md)

# baton 設計仕様

状態: 再構築 EPIC（タスク sk-v3qi.1）の草案。

## 0. 範囲、出典、中心となる考え方

baton は、`herdr-tab-orchestration` skill（以下「現行 skill」）を小さなプログラムで置き換える。中心となる考え方は次の 1 つである。

> エージェントは、次に何をするかを決めない。`baton next --as <role>` が、タスクストア、セッションランタイム、baton 自身の記録を読む。そして §3.3 の閉じた集合から、アクションをちょうど 1 つ出力する。出力には、実行するコマンド行と、受け付ける結果値が正確に書かれている。エージェントはそれを実行し、`baton done <action-id> --result <value>` で報告する。エージェント自身の判断は、baton が欄を用意した中身に限られる。対象は、`WORK` の作業内容、`PLAN` の子タスク一覧、`RECEIVE` の分類トークン、`WRITE`/`ASK`/`REPORT`/`RULE_REVIEW` の自由テキスト、記録付きの fallback 1 種（§3.5）である。次のアクションを選ぶことはない。

目標の出典（記号はこの仕様独自のものである。インベントリは別の記号を使う）:

| Id | 出典 | 内容（要約） |
|---|---|---|
| A | autonomy-contract-v1（タスク sk-mp6g、ledger lr-mwfaux5hlphd、lr-mwcc9q8ojwhj） | 親リクエスト単位で、初回リクエスト成功率と介入ゼロでの受入率が 99% 以上。人間の介入はすべて数え、1 リクエストあたり 1 回以下。停滞から進捗までの p95 が 15 分以下。コストと安全の上限。独立した評価者。常設・ログ・ミラーの新規タスクや cron は作らない。backfill はしない |
| B | タスク sk-wrmn | 固定手順（スクリプト出力 → 固定の次ステップ）に従い、判断なしで必要な状態に到達する |
| C | ゲート sk-w6pc | worker が EPIC を最初から最後まで所有する。条件は 5 つ |
| D | ledger lr-mwwtf7u4z0cd | 設計上の選択は、自律の目標に基づいて orchestrator が行う。ユーザーの手間が増える選択肢は選ばない |
| E | タスク sk-2izp | 常駐 watcher は置かない。変更時に通知し、内容を pull し、定期チェックをバックストップにする |
| F | タスク sk-hr8 | ユーザーの回答を取りこぼさない。承認リクエストを溢れさせない |
| G | タスク sk-3lo7 | 作業を減らさずに Claude の使用量を目標未満にする。Codex ができることは Codex に任せる |
| H | ledger lr-mwfblgkcd6ap | orchestrator のロールオーバー: 間隔 3 時間以上、1 日 5 回未満（8 回まで許容）、稼働 5 時間は 5 時間上限の範囲内、1 週間は週上限の範囲内、待ち時間 3 分以下、取りこぼし 0 |
| I | ledger lr-mwk57kgslwkc、lr-mwk57o5guctf | worker のロールオーバーは、(1) 進められるものが何もない場合、または (2) 自動 compaction が近いと確認できる場合に限る。context サイズを理由に dispatch を止めない |
| J | sk-v3qi.1 へのユーザーのタブ回答、2026-11-27T12:18Z | セッションランタイムは差し替え可能にする。コアは Herdr を前提にしない |
| K | タスク sk-ief1 | ロールオーバーをまたいだリクエストが脱落した。ユーザーはこれをロールオーバー構成の欠陥と呼んでいる |

検証の方針: ledger ルール sk-9rop に従う（形式モデルは事前検証と replay 適合性のためのものであり、実行時の判断は TypeScript の関数である）。矛盾するルール sk-s2b0 は未決事項である（§7 O1）。

## 1. 測定可能な要件としての目標

すべての行は、スクリプトまたはハーネスが書いた記録から数える。エージェントが渡す値（`baton done` の `result`、自由テキスト）だけを根拠に数えることはない。`baton audit` が、それらを L2/L3 と突き合わせる。UNKNOWN と未観測は、合格として数えない。

記録（新しい cron、常設タスク、ミラータスクは作らない。L1 と L6 は CLI が書くファイルであり、タスクではない）:

- **L1 アクションログ** `actions.jsonl`。追記専用で、baton CLI だけが書く。スクリプトが観測するフィールドは、action id、role、session、task、request、kind、コマンド行、入力スナップショット（L4、L5）、issued_at、started_at（発行後にそのセッションで最初に起きた L2 イベント。アクションの下で動くコマンドが `started` 行を書く。自分のコマンドを持たない WORK は、その L2 イベントを見た停滞の記帳（`tick` / `next` / orchestrator の notify）が書く。done_at より後には書かない）、done_at（書いた主体 `by` 付き。セッションが報告した result を `baton done` が書いたものは `agent`、それ以外は `baton`）と、baton がセッションに届けたすべての文（`send`、`notify`、配車時の prompt）の届け出記録（delivery id、session、文の hash、delivered_at）である。エージェントが渡すフィールドは result である。
- **L2 セッションの transcript**。ハーネス自身がセッションごとに持つファイル（Claude Code の JSONL、Codex のセッションログ）。ユーザーのターンと、すべてのツール呼び出しを含む。Claude Code は sub-agent ごとに別のファイル（`<.jsonl を除いた transcript のパス>/subagents/**/*.jsonl`）に書く。audit はその中のツール呼び出しを親セッションのものとして読み（そのファイルのパスのハッシュを持つ `subagent` 欄を付けて記録する）、human turn は読まない（user 行は親のエージェントが書いたものだからである）。アクションの開始の判定には使わない。カーソルはファイルごとに持ち、1 回の run はそれ以降に追記された分をすべて読む。遡っては読まない。sub-agent を読むようになる前から audit していたセッションは、その時点にあるファイルを飛ばし、その時刻を記録する。新しいセッションは、transcript と同じ起点から読む。読めなかったファイルやディレクトリがあった場合も、同じように時刻を記録する。読んでいない部分が窓の中にある、まだ読み終わっていないか読めないファイルがある、最後の audit run がこの対応より前のもの、のいずれかの間は、R10 は `unknown` で、pass にしない。**人の発言**とは、L2 のユーザーのターンのうち、ハーネスの差し込み（task の通知、sub-agent の hand-back、system reminder、Claude Code が compaction のときに書く要約 `isCompactSummary`）でもなく、届け出記録にも対応しないものをいう。対応は文の中身だけでなく出どころで決める。ある届け出記録に対応するのは、そのセッションで delivered_at より後の最初のユーザーのターンのうち、文の hash が同じものである。1 つの届け出記録が対応するターンは 1 つまでである。したがって、人が baton の prompt と同じ文を打っても、それは人の発言として数える。baton を使い始める前から動いていたセッションは、時刻を指定して audit を始める。`baton audit|next --audit-from <RFC 3339>` は、まだ cursor が無いセッションの最初の読みを、その時刻以降の最初の transcript の行から始める。それより前の入力（cron の prompt を含む）は分類しない。cursor ができた後は、この flag は何も変えない。登録時刻（L6 に無い）や cron prompt の除外（transcript が確実に区別しない）ではなくこの形にした。時刻は `report --since` と同じく観測する側が決める（bt-rcq.54）。
- **L3 タスクストア**。beads のイベントとコメント（assignment、status、ゲート、ラベル）。user 由来のものは、`baton report` が `--user-actor` で指定した actor について beads の events journal（`bd events export`）から読む。journal は replica ごとで、bd の保持期間に縛られる。R15 は `refs` で定義する。user の actor を指定したとき（`next --user-actor`、または `dispatch-policy.json` の `userActors`）、`next` は task を持つ action を発行するたびに、その task の user の event（現在まで）のうち、前の action がまだ載せていないものの id を `refs` に書く。event のあとにその task へ最初に発行された action がそれを参照し、R15 はその action で event を確かめる（所有者が別の task で次に出した action では確かめない）。actor も events ファイルも指定しない `report` は、同じ `userActors` を使う。journal が読めなければ参照されないまま残る（警告。`next` は失敗しない）。観測は受け入れから始まり、遡って数えない。`report --since <RFC 3339>`（評価者が決める。既定値なし）は、それより前の human turn と user の event を、以前に始まった request に紐付くものも含めて R3 と R15 から外し（gate bt-2f6 の A。request を始める `new_request` の turn は残る）、R2・R3・R15 の `outsideObservation` に一覧で残す（観測の開始前にユーザーが閉じた、試験運用自身の承認ゲートはこれにあたる）。`since` の時刻以降の user の event のうち、どの request にも属さない task のものは、紐付かないまま評価者に渡す（journal に request への紐付けは無く、照合規則も足さない）。waiting_human の entry は窓で外さない。そのような event は、所有者が `baton event-disposed <journal-id> <request|none> --session <name>` でその行方を記録する（L1 の `exec` `l3_event_disposed`。同じ event の最初の記録だけが効く）。R15 はそれ以後その event への action を待たず（その task へすでに ref なしで発行された action があれば、見逃しのまま残る）、`disposedEvents` に一覧で残す。store が知っている request を名指すと、R3 でその request に紐付く。`none` は何にも紐付けず、event は R3 で紐付かないまま評価者に渡る。disposition が数を減らすことは無い。同じ窓は R6 と R10 にも効く（それぞれの `outsideObservation`）。`since` より前に解消した stall は測らない（`since` の時点で開いていた stall は数えたまま）。`since` より前の off-table の command、unclassified の command、judgment は数えない。直近の audit run は coverage（読めなかった session）として引き続き効き、L1 にあって L6 に無い session は引き続き開示する（遡って足さない）。R10 (a) は baton の自動化だけに適用する（gate bt-9cm の A）。`report --manual-session <id>`（繰り返し可。評価者が、cutover 前の pilot の orchestrator など、手で運転していると分かっている session を名指す。既定値なし）は、その session の off-table の command と unclassified の command を R10 (a) から外し、名前と件数を `outsideAutomation` に残す。audit は引き続きその session を読み（coverage と `missing` は変わらない）、R10 (b)（judgment）も変わらない。cutover 後は、評価者がこの flag を渡さなくなる。R6 は、orchestrator が人のゲートを待っている間の stall を数えない（gate bt-2nf）。`report --gate-wait <gate-id>,<start>[,<end>]`（繰り返し可。評価者が人のゲートの待ちを 1 件ずつ名指す。`end` を省くと、そのゲートはまだ開いていて now まで。既定値なし）は、名指した待ちと各 stall の重なりをその stall から外し（重なりは併合して、同じ時間を 2 度外さない）、待ちごとに gate id と外した時間を `excludedHumanGateWaits` に残す。usage の保留を待っていた時間は名指さず、そのまま R6 に数える（usage の制御に失敗した、コーディングエージェント側のミスとして）。R6 の evidence は、すべての stall も `stalls` に、課金される時間の長い順に一覧で残す（session、`since`、`end`（まだ開いているものは `now`）、外す前の長さ、外した時間、課金される長さ（`p95Ms` と `maxMs` の元の値）、重なる名指しの待ちとそれぞれの重なり）。長い stall を区間ごとに読むためで、判定は変えない。
- **L4 ランタイムのスナップショット**。`next` と `tick` のたびに取る adapter の `state`。`tick` は登録済みの session ごとに 1 tick 1 件の `runtime` 記録 `{session, state, at}` を書く（読めなければ `not_read` か `unknown` と `reason`。読み取りは並列で、1 件ごとに時間を区切る）。`next` は呼ばれるたびに自分の session の `runtime` 記録を 1 件書く（形も理由も tick と同じ。registry に記録が無い session も `not_read`）。読み取りは 5 秒で区切り、記録を書けなくても `next` は失敗しない。この記録ができる前の呼び出しには記録が無く、あとから足さない。自分で登録した orchestrator には adapter の handle が無い。`next` や `tick` を呼んだのがその session 自身のとき（`tick` では、呼び出し元の Claude session id が記録の id と一致するとき）は、呼び出し元の `HERDR_PANE_ID` が指す pane を読み、handle は保存しない。それ以外の handle の無い記録は、その理由付きの `not_read` のままにする。`unknown` の `reason` の末尾には、adapter が分かるときは読めなかった理由（runtime のエラー、または知らない状態の値）を、1 行で、ホームディレクトリのパスを除いて残す。
- **L5 使用量**。`next` と `tick` のたびに取るハーネスの使用量。呼ぶたびに `usage` の記録を
  `actions.jsonl` に 1 件追記する。数値、または `known: false` と理由。元が無いことが見える。R7 は
  標本のうち最も高い週の割合（または評価者が渡した数値）を読み、根拠を示す。
- **L6 セッション記録** `sessions.json`。セッション id ごとに、runtime、handle、cwd、env、model、agent 定義、role、state を持つ。現行の dispatch registry を置き換える。`state` は baton が最後に書いた lifecycle の段階（`working`、`stopped`、`retiring` など）であり、adapter を読んだ値ではない。task を close した worker も session が生きている間は `working` のままで、実際の adapter の `state` は L4 の記録が持つ。orchestrator は最初の `next --as orchestrator` で登録される（role `orchestrator`、handle なし。既存の記録は変えない）。以後、audit の session 一覧に入る。記録を消すものは無く、去った session は終了時の state（`stopped`、`retired`）のまま残る。この登録ができる前に動いた session（試験運用の最初の orchestrator、2026-12-02）は L6 に入ったことが無く、あとから足さない（遡って数えない）。その痕跡は L1 の `issued` 記録の `session` で、R10 はこのような session を `coverage.sessionsInL1NotInL6` に一覧する。
- **L7 テレメトリ**: ハーネス自身が出す OpenTelemetry のメトリクスとイベント（Claude Code と Codex。セッションごとのトークン、コスト、ツールの判断）。ローカルのコレクターがファイルに受け取る。書くのはハーネスであり、エージェントではない。ユーザーの指示 2026-11-27T14:10Z: 目標の評価にはテレメトリが必要である。
- **E1 評価者が取得するもの**。従量課金の LLM コストについてはプロバイダの請求エクスポート。あわせて定期トリガーの設定。評価者が収集するもので、介入ではない。

単位は、親ユーザーリクエスト 1 件である（A）。リクエストとは、ラベル `request` を持つ beads タスクである。作成できるのは `RECEIVE` アクション（§3.3）だけで、元の受入基準と期日は固定フィールドとして持つ。子タスク、worker、セッション、リトライは、分母を増やさない。

| # | 出典 | 要件 | 数えるもの | 記録 | 評価者 |
|---|---|---|---|---|---|
| R1 | A | 初回リクエスト成功率 99% 以上 | 再リクエストなしで、元の基準どおりに受け入れられたリクエスト | L3 のリクエストフィールドと受入イベント | 独立した評価者 |
| R2 | A | 介入ゼロでの期日内受入率 99% 以上 | 元の期日より前に受け入れられ、R3 の数が 0 のリクエスト | L3 と R3 | 独立した評価者 |
| R3 | A | 人間の介入は 1 リクエストあたり 1 回以下、すべて数える | 任意のセッションの L2 にある人の発言すべてと、ユーザーが書いた L3 イベントすべて（ゲートの回答、コメント、承認、催促、代理操作、正当な待機）。`baton audit` が、これらを開いているリクエストに対応づける。対応づかないものは評価者に回す。`RECEIVE` が new_request に分類した発言はリクエストの起点であり、介入に数えない | L2、L3 | baton audit。評価者が確認 |
| R4 | A | 不要な介入 0。採用済みの同等の判断の再確認 0 | 先例の検索（キーとともに L1 に記録）でヒットがあったのに開いたゲート | L1、L3 | 評価者 |
| R5 | A | 人間の判断のたびにルール化レビューを 100% 実施 | クローズしたゲートとユーザーの回答のうち、結果つきの `RULE_REVIEW` アクションが続いたもの | L1、L3 | baton report |
| R6 | A | 停滞から進捗までの p95 が 15 分以下、全件 60 分以下 | 停滞の起点から、それを解消するアクションの `started_at` まで。`started` 行が無いときは、発行後の最初の L2 イベントの時刻で、セッションが報告した done_at を超えない。イベントが見えないときは、その done_at を使う（`failed` と報告されたアクションを除く）。baton が書いた done は使わない。起点とは、ある role に CAN アクションがあり、そのセッションがアクションを実行していない状態になった最初の L3/L4 の時点である。`next` だけでなく `tick` も計算する | L1、L3、L4 | baton report |
| R7 | A、G | Claude の週間使用率 90% 以下。計画外のクォータ・予算停止 0。従量課金の LLM は月 3000 USD 以下 | 使用量サンプルから出す週間上限の使用率、セッションごとのトークンとコスト、`STOP quota` アクション、請求エクスポート | L5、L7、L1、E1 | 評価者 |
| R8 | A、G | 受入済みリクエストあたりのコストがベースライン以下 | リクエストあたりの Claude/Codex 使用量。監視、ロールオーバー、リトライ、失敗を含む。ベースラインは sk-3lo7.11（比較のみ、backfill なし） | セッションごとの L7（L1/L6 を介してリクエストに結びつける）、L3 | 評価者 |
| R9 | A | ユーザーへの被害、重大な権限逸脱、回復不能な破壊、秘密の漏洩、作業データの漏洩: それぞれ 0 | インシデント | L2、L3 | 評価者 |
| R10 | B | `WORK` の外での判断なし | (a) どの発行済みアクションにも対応しない状態変更コマンドが L2 にある件数 = 0。(b) すでにルールがある場面での fallback 判断イベント = 0。すべての fallback イベントに `RULE_REVIEW` がある | L1 と L2 の突き合わせ | baton audit。評価者が確認 |
| R11 | C | EPIC の owner: (1) owner に CAN アクションがあるのに `WAIT`/`STOP` した件数 = 0。(2) `CLOSE_EPIC` の計算された前提条件ではなく、エージェントが EPIC の完了を判断した件数 = 0。(3) worker に任せた EPIC について、EPIC あたりの orchestrator の支援の action ≤ 3（配車、担当の交代、worker のための task 作成、担当への発言。merge と自動の起こしは数えない。数えられないものは unknown であり、0 にしない）。EPIC の全期間で数える（`--since` で窓を切らない）。容れ物の EPIC（task を入れるだけの箱）は、評価者が `report --container-epic <id>` で名指しし、かつ worker が一度も持っていないときだけ外し、一覧に残す（根拠と述語は EPIC の担当の実装メモ）。(4) owner の `STOP`/`WAIT` で、理由が {epic_done, gate, pr_merge} の外にある件数 = 0（`day_end` と `away` は全体の停止なので、ここでは数えない）。(5) 子タスクあたりのトークンがベースラインを超えない | kind、理由、EPIC ごとのアクション。タスクごとのトークン | L1、L3、L7 | baton report |
| R12 | H（範囲は §7 O2） | ロールオーバーの間隔 3 時間以上。1 日 5 回未満（8 回まで）。稼働 5 時間は 5 時間上限の範囲内、1 週間は週上限の範囲内。待ち時間 3 分以下。handoff 項目の取りこぼし 0 | `ROLLOVER` アクション、使用量の窓、後継が消費しなかった handoff 項目 | L1、L5、handoff ファイル | baton report |
| R13 | I | worker のロールオーバーは理由 1/2 の場合だけ。context サイズを理由に dispatch を保留しない | 計算した述語つきのロールオーバー。CAN タスクと余力があったのに遅れた dispatch と、その理由 | L1 | baton audit |
| R14 | E、G | やることがないのに LLM が起こされた件数 = 0 | notify またはトリガーで始まった LLM ターンのうち、最初の `next` が `WAIT`、またはすでに受け取ったのと同じ `STOP` を返したもの。数えるのは、notify 時点と、その最初の `next` の時点で L1 の入力スナップショットが等しい場合だけである（間に変化があれば、空の起動ではない） | L1、L2 | baton report |
| R15 | F、K | ユーザーの入力を取りこぼさない | owner の次の `next` までに、どのアクションからも参照されなかった人の発言（L2）とユーザーが書いた L3 イベント | L1、L2、L3 | baton audit |
| R16 | A | 常設・ログ・ミラーの新規タスクや cron を作らない | 切り替え前後の cron、定期トリガー、常設タスク | E1、L3 のラベル | 評価者 |

評価期間は A のとおりで、変更しない。初期評価は 2 週間 / 20 リクエストである。正式評価は、直近 100 リクエスト、4 週間、1 か月分のコスト、受入後 7 日である。回復イベントは 20 件で、うち自然発生が 5 件以上とし、自然発生と注入は分けて数える。観測を始めるのは、実際のデプロイと収集経路の受入が済んでからだけである（§6 ステップ 4）。

## 2. 現行 25 メカニズムの維持 / 廃止 / 再構築

維持とは、参照用として残すことである。構築時に読むが、そのままコピーはしない。再構築とは、機能は残し、仕組みを baton の中で作り直すことである。廃止とは、baton に対応するものがないことである。根拠はインベントリを引用する。インベントリの §2 の課題と、§5 のギャップ表を使う（そこでの列 A–G はインベントリの記号である。A は contract、B は sk-wrmn、C は sk-w6pc、D は lr-mwwtf7u4z0cd、E は sk-2izp、G は sk-3lo7）。

| # | メカニズム | 判定 | 移行先 | 根拠 |
|---|---|---|---|---|
| 1 | tab dispatch の手順 | 再構築 | `DISPATCH` アクションと adapter の `create` | SKILL.md に約 650 行の散文がある。ギャップ B ○（手順の飛ばし: sk-i91q、sk-qb9r） |
| 2 | agent_prompt の入力 | 再構築 | adapter の `send`。busy/プレースホルダの扱いをコードに持つ | busy のリトライは散文にしかない（survey §1）。プレースホルダの読み違い sk-i91q。sk-e1pc.6 |
| 3 | dispatch registry / resume | 再構築 | L6 セッション記録と、env を復元する adapter の `resume` | 再起動後に env が失われる: sk-hr8.57（クローズ済み）、sk-fhb6（.py）。同じ種類のものが今日も報告されたが、まだタスクはない。sk-cvm3、sk-e1pc.23、sk-iygf、sk-u5qq。ギャップ A ○ |
| 4/5 | beads のメッセージング、bd_watch、SendMessage | 維持（参照のみ） | baton は sk-2izp の目標に従う。書き込み時に通知し、pull し、定期バックストップを置く | sk-2izp の下で再構築の途中（凍結中）。25 分ごとに空振りで起こされる。ギャップ E ○ G ○ |
| 6a | status ルールと FSL 仕様 | 維持 | 不変条件 I1–I10（I5 は未使用）を baton のモデルに引き継ぐ | ルールが 1 か所にあるのは B に合う |
| 6b | bd_status ラッパーのコード | 再構築 | `core/task.ts` の遷移関数。CI で replay 適合性を検証する | bd_status.ts は 85 コミット中 63 が修正。conform.ts は手動 |
| 7 | bd_ask / ゲート / 先例 / ledger | 再構築（最小限） | 固定テンプレートのゲート。baton 自前の判断ルールストア（§3.1）での完全一致キー検索。現行の ledger は読み取り専用（O3） | bd_ask.ts が 5,883 行、テストが 10,143 行。気軽に質問すると承認が溢れる（sk-hr8）。ギャップ A ○ D ○ |
| 8 | 承認 judge | 廃止 | なし。承認は分類器に渡さない | 誤許可 2 件で撤回済み。A により sk-yqaf.12.17 の再開は禁止 |
| 9 | 日次開始 / 離席 / 中断 / 日次終了 | 再構築 | ステップマシン（§3.2、付録 A） | ギャップ A B D ○。sk-wrmn、sk-xrpa、sk-baau、sk-t0pb、sk-kned。day-start-end.md は 124 コミット |
| 10 | orchestrator のロールオーバーと測定 | 再構築 | ポリシーフラグ付きの `ROLLOVER`（§3.2）。構造化 handoff | sk-wrmn（エージェントが保留を判断した）、sk-ief1（自由テキストの handoff でリクエストが脱落した）。ギャップ A B D G ○ |
| 11 | worker のロールオーバー | 再構築 | `decide()` の中の厳密な述語（§3.2） | 散文の「本当に実行可能な作業がない」（survey §6） |
| 12 | retire と retrospective の fork | retire を再構築 | `RETIRE` = adapter の `stop` と L6 の更新。retrospective skill は 1 つのフック点で呼ぶ | retire のバグが 10 件。retrospective は別 skill |
| 13 | cron の事前チェック / 5 分 / 毎時 / 使用量 | 再構築 | スクリプトだけの `baton tick`（§3.1）。事前チェックの事実は `decide()` の入力になる | cron_precheck.ts は 62 コミット（修正 46）。hourly-check.txt は 89 リビジョン。sweep の予算超過 sk-4bxr、sk-8rbq。事前チェックの出力は「ヒントであり、全ステップは引き続き実行される」（survey §4）。ギャップ A B G ○ |
| 14 | patrol / sweep / digest / archive / stale | 別個のメカニズムとしては廃止 | 停滞と孤立の検出は `decide()` のルールになる | bd_sweep.ts は 131 コミット中 101 が修正。セクションの無言の消失 sk-98b1。ギャップ A B ○ |
| 15 | usage gate / opus スロット / スロットリング | 再構築 | 決定的な dispatch 上限。ユーザーの直接のリクエストはスロットリングしない | ルール 6 がユーザーの直接のリクエストを止めた（sk-ief1）。ギャップ A G ○ |
| 16 | merge_deploy と deploy 保留 | 維持（参照） | `MERGE` アクションだけ。skill のデプロイは skills リポジトリに残す | sk-e1pc.60。デプロイは skills リポジトリ固有 |
| 17 | 2 つの orchestrator とサポート | 後で再構築 | profile/DB ごとに baton インスタンスを 1 つ置く。profile をまたぐサポートは、拒否パターンと人間ゲートを持つ固定アクションとし、LLM の投票は使わない | support_request.ts は 1,048 行で、`claude -p` の 3 票 judge を使う。ギャップ C ○ |
| 18 | EPIC の所有 | 再構築 | `PLAN` と `CLOSE_EPIC` アクション。R11 が C を数える | sk-hr8.75。EPIC のバグが 26 件。ギャップ C ○ |
| 19 | 依存関係の削除 / 監査 | 廃止 | なし | どの目標にも現れない（ギャップ表: すべて –）。テストが 3,852 行 + 6,384 行 |
| 20 | codex exec | 再構築（不安定なテストから得た教訓は参照として残す） | `codex` runtime adapter とレビュー実行器 | G は Codex を必要とする。不安定なタイムアウトテスト sk-l5hf、sk-e1pc.56 |
| 21 | 準備用サブエージェント | 廃止 | `decide()` による決定的なテンプレート埋め | サブエージェントが手順を飛ばす（sk-93s.63）。ギャップ B ○ |
| 22 | テレメトリ | 再構築 | L7: ハーネス自身の OpenTelemetry 出力をローカルで収集する（参照: 現行のコレクター設定と境界テスト） | インベントリのギャップ表には対応する目標がないが、R7、R8、R11(5) にはセッションごとのトークンとコストが必要である（ユーザーの指示 2026-11-27T14:10Z） |
| 23 | behavior-review フックと Jev | 外に残す | skills リポジトリに残す。baton は Jev を分類器ポート（§3.5）経由でだけ使う | ギャップ B ○ G ○。sk-id6.6.55 NOT_ACCEPTED |
| 24 | 共通 lib | 廃止 | Deno 標準ライブラリ上の baton 自前の小さな lib | 目標なし |
| 25 | ルールの優先順位 / 開発規約 | 散文は廃止。短い contributing ガイドは残す | 優先順位は `decide()` のコード上の順序になる | 優先順位の散文自体が判断を求めている（ギャップ B △） |

廃止: #8、#14（別個のスクリプトとして）、#19、#21、#24、#25（散文）。

## 3. 最小限の骨格

### 3.1 構成要素と用語

```
agent ──runs──▶ baton CLI ──reads/writes──▶ task store (beads)
                    │
                    ├──drives──▶ runtime adapter ──▶ Herdr | headless Claude | Codex | …
                    ├──writes──▶ L1 action log, L6 session record, handoff file
                    ├──reads───▶ L2 transcripts, L5 usage, L7 telemetry
                    └──reads/writes─▶ decision rule store
periodic trigger ──▶ baton tick (script only) ──notify only when actionable──▶ session
```

- **baton CLI**（Deno、TypeScript）: `next`、`done`、`tick`、`audit`、`report`。判断は純粋関数 `decide(role, state) -> Action` ただ 1 つである。I/O はこの関数の外に置く。
- **CAN アクション**（作業の CAN）: `decide()` が、ある role に対して返し得るアクションのうち、`WAIT`、`STOP`、`ROLLOVER`、`RETIRE` 以外のもの。worker の交代の判定（§3.2）、R6、R11(1) で使う。
- **actionable**: `WAIT` と `STOP` 以外のすべてのアクション（CAN アクションに `ROLLOVER` と `RETIRE` を加えたもの）。`tick` の notify で使う。
- **タスクストアポート**: 最初は beads（`bd ... --json`）。すべての書き込みは baton を通る。不変条件 I1–I10 を守り、対象を所有するセッションに通知する。
- **ランタイム adapter ポート**（J）:

  | 操作 | 契約 |
  |---|---|
  | `create(spec)` | セッションを開始する（cwd、env、model、agent 定義、プロンプトファイル）。セッション id ごとに冪等。L6 に書く |
  | `send(handle, file)` | `state` が `idle` と 2 回確認できたときだけプロンプトを渡す。busy/プレースホルダの扱いとバックオフを担う。`delivered` / `busy_timeout` / `dialog` / `gone` を返す |
  | `state(handle)` | `absent` / `starting` / `idle` / `working` / `dialog` / `exited` / `unknown` |
  | `resume(handle)` | 止まったセッションを、L6 の env、model、agent 定義で再開する（env が失われる種類の不具合 sk-hr8.57、sk-fhb6 を直す） |
  | `stop(handle)` | 停止し、`absent` を確認する |
  | `notify(handle)` | 固定のプロンプト "run baton next" を idle のセッションに渡す（内容は含まない） |

  最初の adapter は Herdr である。続いて headless Claude と Codex を作る。コアはランタイム名を一切持たない。
- **`baton tick`**: スクリプトだけで動き、LLM は使わない。有効な role ごとに `decide()` を実行し、停滞の起点（R6）を更新し、カーソルから `audit` を実行する。`notify` を呼ぶのは、結果が actionable な role に対してだけである（`WAIT` と `STOP` には呼ばない。`STOP` は、その条件を作った段が 1 回だけ届ける。例: 日次終了の E2）。起動は、現行の定期チェックを置き換える唯一の定期トリガー（O5）が行う。静かな tick は LLM ターンを始めないので、R14 には数えない。
- **`WAIT`**: エージェントはターンを終える。起こすのは `notify` である。`notify` は、その入力を変えた baton の書き込み、または `tick` が送る。ブロックする待機コマンドは置かない。常駐 watcher も置かない。
- **構造化 handoff**: 項目（`{id, kind, task, request, next_action}`）を並べた JSON ファイル。`ROLLOVER` または日次終了が書く。後継の `decide()` は、全項目が消費されるまで、項目ごとにアクションを発行する（K、R12）。
- **許可リスト**: セッションごとのリスト。ダイアログのパターンと、それに対する固定の回答を持つ。そのセッションに既にある権限設定から導く。変更は人間ゲートを通す。
- **ゲートテンプレート**: 固定の 4 部分（何を決めるか、なぜ今か、各選択肢の効果、推奨）と、固定の回答トークンからなる。
- **判断ルールストア**（ユーザーの指示 2026-11-27T14:09Z）: baton 自前の、採用済みルールのストア。各ルールは、キー（判断の種類 + 場面を特定する固定フィールド）、条件、範囲、例外、結果、出どころ（ゲート、ユーザーの回答、LLM の判断）、status（active / superseded）を持つ。書き込めるのは `RULE_REVIEW` の結果だけである。`decide()` が、振り分けの最初のステップとして読む（§3.5）。現行 ledger の内容を取り込むかどうかは、切り替え時に決める（O3）。

### 3.2 状態機械

**リクエスト**: `received → planned → working ⇄ waiting_human → awaiting_acceptance → accepted | rejected`。作成できるのは `RECEIVE` だけである。`waiting_human` に入るたびに、介入として数える（R3）。`rejected` は `planned` に戻り、元の基準と期日を保つ。`accepted` から出られるのは、受け入れの取り下げ（`withdraw_accept`、bt-rcq.52: すでに受け入れたリクエストをユーザーが差し戻す）だけで、`rejected` になり、却下 1 回として数える（R1）。

*RECEIVE のあと（bt-rcq.31）*。タスクの metadata に `request_ref=<リクエスト id>` があれば、そのタスクはそのリクエストを担う。その下の子タスクも担う。`baton request plan <request> <task>...`（リクエストを受けたあと、オーケストレーターが実行する）は、各タスクに紐付けを書き、`received → planned` に進める。別のリクエストに属するタスク、リクエストやゲート、閉じたタスクは、何も書く前に拒否する（別のリクエストに属するタスクには、祖先から引き継いだものも含む。実行するセッションは baton は確かめない）。`next` と `tick` は、判断なしに、紐付いたタスクの子孫も含めてタスクの状態だけでリクエストを進める。紐付いたタスクの 1 つが `open` を過ぎて閉じていなければ `planned → working`、紐付いたタスクがすべて閉じたら `working → awaiting_acceptance` である。どの遷移も `applyRequest` を通り、L1 の `exec` 記録（`request_planned`、`request_step`）になる。リクエストを持つタスクについて `next` が出すアクションは、`issued` 記録の `request` にそのリクエスト id を持つ。リクエストに紐付いた（またはその下の）タスクは、ユーザーの直接のリクエストの作業なので、`request` ラベルの下のタスクと同じく、使用量の上限では止めない。`plan` は、子孫が別のリクエストに属するタスクも拒否する。

*誰が決めるか（ゲート bt-4th、回答 A）*。`baton request accept|reject <request> --by <actor> --session <name>` は、`applyRequest` を通して `awaiting_acceptance → accepted | rejected` に進める。本物のリクエストを決められるのはユーザーの actor だけで、`--by` は `--user-actor` か `dispatch-policy.json` の `userActors` のどれかでなければならない。受け入れ基準が `TEST REQUEST, not from the user:` で始まるリクエスト（固定フィールドなので、RECEIVE のあとに印を付けたり外したりできない）は、`--by orchestrator --test` でも決められる。その場合、L1 の記録にユーザーの判断ではないと残し、report は有効な test リクエストを R1・R2・R8 のリクエスト集合から外す（RECEIVE の突き合わせ、R3 の介入上限、有効性の検査には残り、R1 の `testRequestsExcluded` に並ぶ。印を持つ無効なリクエストは外さない）。拒否を含むすべての試みは、L1 の `exec` 記録 `request_decided <request> <accept|reject|withdraw> by=<actor>` になり、拒否したときはリクエストに何も書かない。`baton request withdraw <request> --by <actor> --session <name>`（bt-rcq.52）は受け入れを取り下げる。`accepted → rejected` に進め、却下 1 回として数え、リクエストの task を open に戻し、`request_accepted_at` を消す。先の `request_decided accept` は L1 に残る。決められる actor は accept と同じである。ほかの actor（worker、評価者）はリクエストを決められない。却下のあとは、新しい作業を指して `baton request plan <request> <task>...` を実行すると `rejected → planned`（モデルの `replan`）に進む。以前のタスクは紐付いたまま閉じており、最初の plan のあとと同じように進む。

**タスク**（beads の status を維持する）: `open → hooked → in_progress ⇄ blocked → closed`。`deferred` は、日付つきの待機（例: usage 待ち、日付つきの保留）または人間が保留する待機にだけ使う。別のタスクを待つ場合には使わない（それは `blocked` である）。現行の `status_rules.fsl` の不変条件 I1–I10（I5 は未使用）が成り立つ（例: I1 は hooked/in_progress ならエージェントが assignee であること。I4 は未解決の blocker があれば blocked であること）。現行の skill に対して、2 つのルールを厳しくする。worker が defer / undefer できるのは、自分が保持するタスクだけである。エージェントが user-feedback ラベルのタスクを close または drop するには、記録された再確認が必要である（R15）。ユーザー本人は直接 close してよい（それが再確認にあたる）。

**worker セッション**: `planned → starting → working ⇄ waiting → rollover_requested → retiring → retired`。これに加えて `stopped → resuming → working`（日次終了、ランタイム再起動）がある。`waiting` は、必ず起こす元（タスク、ゲート、PR）を名指しする。
worker 自身の `bd` の書き込みは、hook を使わずに、その session 名で記録する。`dispatch --create` は新しい tab の環境に `BEADS_ACTOR=<session>` を入れる（L6 に残るので `resume` でも戻る）。さらに `WORK` の出力は毎回、書き込む `bd` コマンドのすべてに `--actor <session>` を付けるように指示し、コマンドの例を印字する。これで、`BEADS_ACTOR` なしで作られた worker も対象になる。どちらも無いと bd は git のユーザーを記録し、L3 では誰が書いたかをたどれず、その名前が `userActors` にあると書き込みがユーザーの操作として数えられる（R3）。
worker の `decide()` は次の順に評価する（ロールオーバー述語もこの中にある）。
0. 種類 `<k>` のライフサイクルの停止記録が有効なら `STOP <k>`（どの CAN アクションよりも先）。
1. CAN アクションがあれば、それを発行する（ロールオーバーはしない）。
2. 理由 2: ハーネスの自動 compaction の閾値の証拠があり、現在の context が余裕の範囲内にあれば `ROLLOVER`。
3. 理由 1: CAN アクションがなく、この worker が持つ未解決の起床元もなく、割り当て済みの未完了タスクもなければ `ROLLOVER`（dispatch キューに返す）。
4. それ以外は `WAIT <wake source>`。閾値の証拠がなければ UNKNOWN とし、ステップ 2 には進まない。

**orchestrator**: `off → day_start → running ⇄ away → day_end → off`（ほかに `running ⇄ paused`。中断は日の区切りなしで全部を止める。付録 A）。`rolling_over` に入れるのは `running` からだけで、ポリシーフラグ `orchestrator_midday_rollover` が `allowed` のときに限る。フラグは今は `prohibited` である（sk-3lo7.5.8、人間の指示）。`prohibited` の間に日中で閾値に達しても、`decide()` は作業を出し続ける（ネイティブの自動 compaction が続く。dispatch は止めない。I）。後継は次の `day_start` で起動する。`allowed` のときは、R12 の間隔と 1 日の上限を満たす場合にだけ `ROLLOVER` を発行する。フラグをどちらの値にするかは O2 である。

日次開始と日次終了はステップマシンである（付録 A）。`next` は 1 回に 1 ステップを返す。各ステップは閉じた結果集合を持ち、結果ごとに次のステップが固定されている。

### 3.3 閉じたアクション集合

エージェントが見るのは `baton next` の出力だけである。すべてのアクションに、結果集合と固定の後続がある。`done --result` は `audit` が突き合わせる（例: `RUN` の `done` に対応する L2 のツール呼び出しがなければ、フラグを立てる）。

| アクション | エージェントがすること | 結果集合 | その後 |
|---|---|---|---|
| `RUN` | 出力された行を、そのまま実行する | アクションごとに出力される | `done` |
| `WORK <task>` | 作業内容（自由判断の領域） | done / blocked:<task> / question | `done` |
| `PLAN <epic>` | 出力されたスキーマで、子タスクのリストを書く | ファイル | baton がスキーマを検証し、タスクを作る |
| `CLOSE_EPIC <epic>` | 出力されたクローズ行を実行する（すべての子がクローズされ、PR がマージされたと計算できたときだけ発行する） | ok / failed | `done` |
| `WRITE <template>` | 自由テキストのフィールド（コメント、報告）を埋める | ファイル | baton が投稿する |
| `ASK <gate>` | 出力された事実から、ゲートテンプレートの各部分を埋める | ファイル | baton がゲートを作る（人間向け） |
| `RULE_REVIEW <decision>` | ルールの有無、条件、範囲、理由を埋める | ファイル | baton が、その判断のタスクに投稿する（R5） |
| `RECEIVE <user turn>` | ユーザーのターンを {new_request, away, return, pause, resume, day_end, answer:<gate>, comment:<task>, other} に分類する。new_request では基準と期日も埋める | トークンとファイル | baton が記録を作成/更新する。`other` は `ASK` に進む |
| `DISPATCH <task>` | 出力された adapter/beads の行を実行する | ok / failed | `done` |
| `MERGE <pr>` | 出力されたマージ行を実行する（レビューが収束し、チェックが通ったときだけ発行する） | ok / failed | `done` |
| `REPORT <task>` | 出力された報告テンプレートを埋める | ファイル | baton が投稿する |
| `WAIT <source>` | ターンを終える | なし | `notify` で起こされる |
| `ROLLOVER` / `RETIRE` | 出力された行を実行し、ターンを終える | ok / failed | 後継、または何もなし |
| `STOP <reason>` | ターンを終える | なし | reason ∈ {epic_done, gate, pr_merge, quota, day_end, away}（中断は worker を `away` で止める） |

`RECEIVE` は、ユーザーのチャットが機械に届く経路である。フック点は、どのアクションからも参照されていない人の発言の後の、最初の `next` である。分類が fallback 判断になるのは、トークンが `other` のときだけである（その場合はゲートになる）。後から別の種類に直された `RECEIVE` のトークンは、`audit` が分類違いとして数える（R10b）。

baton の内部では、ツールの結果は固定のアクションに対応づけられる（例）:

| イベント | 固定の次アクション |
|---|---|
| adapter の `send` が `busy_timeout` | コードで決めたバックオフの後に同じ send をする。最大 3 回まで。それでもだめなら、証拠を付けて `REPORT` |
| adapter の `state` が `dialog` | 許可リストに一致すれば、固定の回答を `RUN` する。一致しなければ `ASK` |
| adapter の `state` が `unknown` | `send` は決してしない。1 tick `WAIT` して読み直す。3 tick 後に `REPORT` |
| beads への書き込みが失敗 | 1 回リトライし、それでもだめなら stderr を付けて `REPORT` |
| タスクに未解決の blocker ができた | block 行を `RUN` する。owner の次のアクションは `WAIT <blocker>` |
| 人の発言、またはユーザーの L3 イベントが現れた | owner の次のアクションが、それを参照する（`RECEIVE` またはゲートの流れ） |

### 3.4 エージェントの担当とスクリプトの担当

| エージェント（LLM セッション） | baton（スクリプト） |
|---|---|
| 出力されたコマンドをそのまま実行する | 次のアクションを選ぶ（`decide()`） |
| `WORK` の作業内容と、`PLAN` の子リスト | dispatch、スロットとモデルの選択、スロットリング |
| `WRITE`、`ASK`、`REPORT`、`RULE_REVIEW` の自由テキスト | ゲートテンプレート、先例検索、介入の集計 |
| `RECEIVE` でユーザーのターンを分類する | セッションのライフサイクル、env 付きの resume、リトライ、notify、tick |
| `done` で結果を報告する | ログ、audit、メトリクスのレポート、EPIC 完了の前提条件 |

### 3.5 判断の振り分け

`decide()` のコード自体では決まらない判断は、すべて 1 本の固定の梯子を下りる。各ステップは、決めるか、次へ渡すかのどちらかである。どのステップの結果も L1 に記録する。

1. **ルールストア**（決定的）: キーが一致する active なルールがあれば、その結果を使う。回答済みの質問に一致した場合は、同じゲートの繰り返しも防ぐ（R4）。
2. **Jev**（高速な yes/no 分類器、ledger sk-7jgj）: 元に戻せて低リスクな分類に限る。その判断の種類に設定した上の閾値以上なら「yes」、下の閾値以下なら「no」と決め、その間なら次へ渡す。
3. **LLM 判断**（ユーザーの指示 2026-11-27T14:09Z）: `next` が kind `judge` の `WORK` を返す。事実と閉じた回答集合が付く。回答は判断イベントとして記録され（R10b）、必ず `RULE_REVIEW`（同じロールに次に出すアクションで、梯子の他の判断より先に出す）が続く。人間のゲートの回答にも、同じように `RULE_REVIEW` が続く。そのため、同じ場面は次回ステップ 1 で決まる。
4. **人間ゲート**: 判断が承認である場合、元に戻せない場合、または閉じた回答集合の外にある場合。

| 判断 | 梯子 |
|---|---|
| 次のタスク、assignee、スロット、モデル、スロットリング | コードのみ（梯子の対象外） |
| worker のロールオーバー | コードのみ（§3.2）。UNKNOWN ならロールオーバーしない |
| ツール、ダイアログ、マージ、push の承認 | ルールストア / 許可リスト / 計算された前提条件。それ以外は人間ゲート。Jev も LLM も使わない |
| ゲートの回答 | 固定の回答トークン（`A`、`B`、…、`approve`、`reject`）。承認でないゲートでは、自由テキストを `RECEIVE` に回す。承認ゲートでは、自由テキストはゲートを開いたままにし、baton が受け付けるトークンをそのゲートに投稿する |
| `RECEIVE` の分類 | ルールストア → Jev → LLM（エージェントのトークン）→ `other` はゲート |
| adapter が `unknown` と言ったときの画面の状態 | ルールストア → Jev（ラベル付けのみ）。分類された状態に対して `send` は決して発行しない |
| 元に戻せるその他の場面 | ルールストア → Jev → LLM → ゲート |

Jev と LLM のステップに渡すのは、`next` が出力する事実（短い断片、秘密は決して含まない）だけである。Jev は、work profile では承認されない限り無効にする（R9）。ステップ 2 と 3 の精度は、独立した評価者が、記録された呼び出しのサンプルで測る。あわせて、L1 に残る後からの矛盾（後のイベントで覆された判断）でも測る。ユーザーによるラベル付けはしない（それは介入になるため）。判断の種類ごとの閾値は、子 6 の一部である。

**「判断なし」の測り方**: `baton audit` は、セッションごとに L2 を読み、状態を変えるコマンドをすべて（タスクストアへの書き込み、ランタイムのコマンド、`git push`、`gh`）、L1 の発行済みアクションと突き合わせる。対応しないものは表の外である（R10a）。これは `tick` のたびに、カーソルから実行する。そのため追加の cron はいらない。最初は検出だけにする。強制（対応しないコマンドを拒否するフック）は、測定の後で決める。

**audit の脅威モデル**: audit が検出するのは、通常の agent の作業での誤りである。agent がわざと回避する場合には耐えられず、セキュリティの境界として頼ってはならない。分類器が読めない形のコマンドは `unclassified` になり、R10(a) は `unknown` になる（pass にはならない）。誤った pass にたどり着くのに、わざと回避する工夫が要る形（変数の値を介した評価、ロード用の環境変数、起動ファイル、前処理プログラム）は、既知の穴であり、audit の保証の外で追跡する。最後の確認は、独立評価者が行う。

**実装メモ（ゲート、子 6）**: 上の本文が決めていなかった点を、実装が決めた。

- ゲートは、ラベル `gate` の beads タスクで、open の間は `needs-reply` でユーザーが保持する。メタデータにテンプレート、前例のキー、選択肢、`gate_created_by: ASK:<action id>` を持つ（ASK アクション 1 つにゲート 1 つ）。baton が作っていないゲートは無効として読み、書き込まない。
- 回答トークンは RECEIVE の結果の行で渡す: `baton done <id> --result answer:<gate> --answer <token>`。ゲートの選択肢にないトークンでは、ゲートも RECEIVE も開いたままになる（承認ゲートには、受け付けるトークンを 1 回だけコメントする）。
- orchestrator の順序: RECEIVE > 停止 > RULE_REVIEW > JUDGE（未ルーティングのシーンを古い順に梯子で処理し、1 回の `next` が出すアクションは高々 1 つ）> ASK > DISPATCH > WAIT。RECEIVE と停止は、ルールストアやシーンを読む前に決める。
- レビューが保留になるのは、ゲートの回答の参照か `gate_closed` イベント（baton の外で閉じられたゲートも同じ。次の `next` で気づく）からで、それを指す（`gate:<id>`）RULE_REVIEW が `rule` か `no_rule` で done になるまで続く。定義は `src/core/review.ts` だけにあり、`decide()` と report が共に使う。
- R4 は、ASK を名指しする `precedent` イベント（なければ、ゲートが開く前のそのキーの最新のもの）を読む。そのキーの有効なルールがあるのに開いたゲートは、再確認として数える。R5 は、発行済みだが done でないレビュー、またはその後のアクションがまだ無い判断を `unknown`、後続のアクションに飛ばされた判断を `fail` とする。
- R10(b) は、`WORK judge` のシーンのキーを発行済みイベント（`refs: ["key:<sha256>"]` または `input.key`）から、ルールストアを発行時点のものとして読む。その判断自身の RULE_REVIEW が書いたルールは除く。
- シーン（梯子への入口）は L1 イベント `scene {id, session, kind, scene, facts, answers, jev_map?}` で、`ActionLog.scene()` が書く（id ごとに冪等）。未ルーティングなのは、`scene_routed {scene, by, outcome?}`、回答集合内の答えで done になった `WORK judge`、done の ASK のどれかができるまで。`none_of_these` で閉じた judge はルーティングしない（回答が閉じた集合の外なので、ゲートへ進む。判断ではないのでレビューも R10(b) の対象にもならない）。`superseded` と `precedent_hit` で閉じた judge も同じ。この 3 つのトークンは回答に使えない。
- `WORK judge` は `task` にシーン id、`detail: judge`、`refs: ["key:<sha256>"]` を持ち、受理する結果は回答集合と `none_of_these`。`done` はゲートロック下で前提（シーンが未ルーティング、レビューが保留でない、ルールストアをもう一度引いて当たりがなければ）を確かめ、意図（`scene judged <scene> <answer>`）を最初に、次に `scene_routed`（`by: llm`）、最後にアクションの close を書く。判断のレビューは `RULE_REVIEW judge:<WORK id>` で、ルールは `llm_judgment`、ルールの outcome はシーンの回答のどれか。ゲートに回ったシーンの ASK は、選択肢 A、B、… がシーンの回答を順に表す（承認の種類は approve / reject）。
- Jev は LowRisk の種類で `jev_map` が正しいシーンにだけ尋ね、yes / no の判断はレビューしない（レビューするのは LLM の判断と人の回答だけ）。
- 未実装: 本物の Jev アダプタ（ポートは窓口だけ）、承認の許可リスト、画面ラベル付け以外のシーン生産者。

**実装メモ（業務終了と離席、子 7 の PR A）**: Appendix A が決めていなかった点を、実装が決めた。

- machine の記録は `day.json`（フェーズはモデルの名前、モード、記録インスタンス id、E3 の期限、worker ごとの `nt`、確認できなかった worker、handoff のカーソル）。ファイルが無ければ `running`、読めなければ orchestrator は `WAIT day_state_unreadable`。各ステップは、これと L6・adapter の状態・L1 を検証済み port（`src/day/projection.ts`）へ射影し、`applyLifecycle` が遷移を許したときだけ効果を実行する。worker の集合は、retired / retiring でない L6 の worker。adapter の状態が `absent` / `idle` 以外（と L6 `stopped` は absent 扱い）なら working と数えるので、その worker には通知も停止もマークもしない。
- RECEIVE `away` / `day_end` は machine を開始する（`begin_away` は `running` からだけ、`begin_day_end` は `running` か `away` から）。記録インスタンス id は開始時に作り、E1 が `lifecycle.json` に書く（置き換えるのは `day_end` / `away` だけで `quota` は残す）。machine が拒否した開始は表示し、失敗した `lifecycle` exec として記録し、RECEIVE は閉じる。`return` はフェーズが `away` のとき return machine を開始する（PR B。下記）。E1-E4 の途中や業務開始中は拒否する。
- orchestrator の順序: RECEIVE > day のステップ > 停止 > RULE_REVIEW > JUDGE > ASK > DISPATCH > WAIT。ステップは `RUN baton day e<n> --record <id>`。E3 は tick のものなので orchestrator には `WAIT day:e3` が返り、machine が進むと `tick` が起こす。E3 の 30 分は E2 の終わりから、注入した時計で数える。
- intent が先: ステップは L1 の `exec` `day <step> <record> [<worker>] intent`、次に効果、最後に `done` を書く。REPORT は L1 の `exec` `REPORT <topic> <record>` で、topic・record・worker ごとに 1 回。使用量の記録（E5）は `usage-samples.jsonl` の 1 行。
- handoff の項目種別は、消費アクションの文を 1 つずつ持つ閉じた表（`src/day/handoff.ts`）。消費（S8）は PR B（下記）。E7 の hook は `hooks.json` の任意の引数配列で、`trigger.json` / `collector.json` は baton 自身の状態。
- リトライ後も失敗したステップは REPORT と `day.json` の `failed` マーカーを書く。orchestrator には `WAIT day:<step>:failed` が返り（RUN の繰り返しにはならない）、`tick` がそのステップを再実行する。マーカーは machine が進むと消える。report（R5、R10(b)）は、day のステップの `RUN` を「次に出たアクション」とレビュー保留中に出たアクションの数え方から除く（day のステップは RULE_REVIEW より先のため）。

**実装メモ（中断と再開、bt-yjg）**: 中断は、定期トリガーとコレクターも止める離席であり、再開は、それらを再び有効にする復帰である。日の区切りではない。handoff も、usage の記録も、業務終了の報告も、orchestrator の交代もしない。

- RECEIVE `pause` は `away` と同じように machine を開始する（`begin_pause`。`running` からだけ。`day.json` の mode は `KPause`）。E1 は `away` の記録を書く。worker（と orchestrator 自身）は `STOP away` を受け取る。worker は中断と離席を区別できず、`decide()` も R11(4) も変わらない。区別できるのは machine（`mode`）だけである。
- E1–E4 は離席のステップである。E3 / E4 が `away` で終わるところで、中断は E7 に進む（トリガーとコレクターを止める。`hooks.json` の `trigger_disable` / `collector_stop` を業務終了と同じように実行する）。そして `Paused` フェーズで終わる。中断モードでは E5、E6、E8 は拒否する。中断の E7 は短いチェックポイントを 1 つ書く（`REPORT pause <record>`。いつ止めたか、停止を確認できなかった worker）。
- RECEIVE `resume` を受け付けるのは `Paused` のときだけで、それ以外は見える形で拒否する（`away` を終えるのは `return`）。フェーズが `Paused` の間は、`return`、`away`、`pause`、`day_end` を拒否する（先に再開する）。`return` を通すと machine の外で `away` の記録が外れ、トリガーが止まったまま残るためである。中断中の業務終了は、再開してからの業務終了になる。
- 中断を始めた日のうちの `resume` は `begin_resume`（`Paused -> S2`、`ret`）である。S2 が記録を外し、S3–S6 は復帰と同じステップで、S9 がトリガーとコレクターを有効にし（`trigger_enable` / `collector_start`）、S10 が報告し（`REPORT resume_done`）、`running` になる。S1、S7、S8 は行わない（handoff は読まず、rollover もしない）。S3–S5（audit の追いつき、期限到来の一覧、usage の読み取り）は復帰と同じく行う。読むだけであり、OS 再起動後の再開では復帰と同じく必要だからである。
- 別の日の再開は業務開始である。`Paused` からの `start`（`Paused -> S1`、`ret` なし）で、業務開始の全ステップ（S1–S10）を行う。orchestrator の交代（S7）と日次の処理を取りこぼさない。入口は業務開始と同じで、新しい orchestrator session の最初の書き込み `next` である（中断を実行した session は中断で止められており、自分自身が後継になってしまうため）。したがって別の日の RECEIVE `resume` は、この入口を示して拒否する。中断した日のうちは、新しい session は日を始めない（`resume` が中断を終わらせる）。S1 は handoff を見つけられない（中断は書かない）ので、handoff が無いものとして報告する。これは前任者の handoff が無い業務開始と同じ扱いである。
- 「別の日」は、machine のタイムゾーン（`TZ`）の **ローカルの暦日** で決める。中断を始めた時刻（`begun_at`）の日付と、RECEIVE の日付を比べる。baton には「日」を表す別の定義が無かった（業務開始と業務終了はコマンドであり、時刻ではない）。`begun_at` が無い、または読めない場合は別の日と数える。業務開始がやることを取りこぼさないためである。
- `Paused` の間は、orchestrator は起こされない（machine は「進行中」ではなく、トリガーも止まっている）。OS 再起動後の入口は orchestrator 自身の session の復元で、そのあとにユーザーの `resume` を受ける。
- 作業側 orchestrator との共同停止（中断の種別を足し、作業側も日の区切りの処理を飛ばさせる control）はこのリポジトリの外にある。baton は machine のフェーズ（`baton day status`、`day.json` の `mode`）と `away` の記録を出すだけで、作業側で変える点は bt-yjg のタスクに書く。

**実装メモ（業務開始、復帰、handoff、rollover フラグ。子 7 の PR B）**:

- 入口（RECEIVE のトークンは増えない）: モデルの `start` は、フェーズが `off` のとき、最後の停止開始以降まだ動いていない新しい orchestrator session の最初の書き込み `next` である（業務終了を実行した session は `STOP day_end` を受け取る。毎日新しい session 名を使う）。最初の `next` が同時に 2 つ来ても S1 は 1 つ（gate lock）。開始時に session を L6 に登録する（role `orchestrator`、state `working`、分かれば `env.CLAUDE_SESSION_ID`。既存の記録の handle・runtime・env は変えない。自己登録した session には handle が無く、通知しない）。RECEIVE `return` はフェーズが `away` のとき `begin_return`: S2（`away` を外す）、S3-S6、`running`。S1 と S7-S10 は飛ばし、handoff は読まない。復帰が終われば `away` は再び使える。`day.json` の無い新しい state dir は `running` のまま。他のフェーズの `return` は従来の効果（machine の外にある `away` 記録を外す）のまま。
- ステップは `baton day s1 .. s10 --record <id>`（S6 は `--worker`、S8 は `--item`。コマンド行に安全に書けない項目 id は `idx-<n>` で指す）。S1: 存在するが読めない・形が壊れた handoff は「無い」ではない。REPORT して留まる。S2 は停止が完了していてもいなくても記録を外し（`quota` は残す）、worker ごとの S6 カウンタを戻す。S3 は `baton audit` と同じ経路で audit を走らせる。S4 は起こす時刻を過ぎた deferred タスクと期限切れのタスク・request を読み取り専用で一覧にする（L1 の exec 1 件。`src/day/timed.ts`、`bd` 経由）。S5 は E5 と同じく使用量を記録し、上限超過なら `throttling in force` を記録する。
- S6（1 アクション 1 worker）: L6 が `stopped` で、呼ぶ直前に adapter が `absent` を返す worker だけを resume する（`runtime.resume` が env を復元する）。L6 が `stopped` なのに adapter が動作中と読む場合は呼ばずに resume 済みと数え、dialog や読めない状態は fail closed。active なのに adapter が `absent` の worker は stopped にして resume する（Appendix A の注）。resume 後に次の確認で再び absent なら失敗 1 回（算術は port が行う）。3 回失敗で REPORT して次へ。他の L6 状態の worker（E4 の確認できなかった worker）は決して resume しない。`planned` / `starting` は S6 の対象外。
- S7 はプロセスを起こさない。後任は業務開始を実行している orchestrator session（`day.json` の `orch`）。`rpend` が立っていれば前任 orchestrator の L6 記録を `retired` にして `rpend` を消し、無ければ飛ばす。
- S8 は、閉じた表のどの種別にも同じ固定の効果で項目を消費する。対象を実際の系で再確認し、`open`（業務開始 orchestrator が引き取り、通常のフローに任せる）か `resolved` を記録し、項目を 1 回だけ消費済みにする（判定は先に L1 に確定し、再実行ではそれに従う）。消費者の無い種別の項目は S8 を fail closed させ、全項目を消費するまで S9 には進めない。S9 は trigger と collector を有効にする（`hooks.json` の `trigger_enable` / `collector_start`、`not_configured` は明示的に記録）。hook が失敗したら REPORT して S9 に留まり、`tick` が（trigger の停止中でも）再試行する。S10 は REPORT。
- rollover フラグ: `policy.json` の `orchestrator_midday_rollover`。判断では `allowed` 以外はすべて `prohibited`（report は `unknown` のまま）。閾値の証拠は入力で、`rollover-evidence.json`（`threshold_reached`、または 0.8 以上の `context_fraction`、と `observed_at`。無い・壊れている・15 分より古い・直近の業務開始や rollover より前のものは unknown で、`rpend` も立てず rollover もしない）。`prohibited` で到達したら `rpend` を 1 回立て、orchestrator は作業を出し続ける。`allowed` で到達したら machine は RollingOver に入り、orchestrator に固定の行 `baton day rollover --record <id>`（モデルの `orch_rollover_done`。session の L6 記録を retired にする）を持つ `ROLLOVER` を出す。R12 の間隔・回数の制限は適用しない（O2）。R13 は worker の rollover だけを数える。

**実装メモ（worker の rollover、RETIRE、retrospective hook point。child 8 PR A）。**
- worker の `decide()` は検証済みモデルの `dec` に従う。停止、CAN、context が近い -> `ROLLOVER` 理由 2、何も抱えていない（その session の open なタスクが無い）-> `ROLLOVER` 理由 1、それ以外は `WAIT`。context の証拠は入力で、`<state dir>/context/<session id>.json`（`rollover-evidence.json` と同じ形とパーサ。rollover した worker は新しい session なので、session ごとのファイルで足りる）。無い・壊れている・古い（15 分）・未来の日付・単純な id でない session id は unknown で、理由 2 にはならない。読むのは worker の書き込みの `next` だけで、停止があれば読まない。ROLLOVER は固定の行 `baton worker rollover --session <s> --reason <1|2>` を出し、述語（`reason`、`context`、`open_tasks`）を発行時の input に記録する。R13 は述語が理由を裏付けないものを fail にし、述語が無いものは `unknown` のままにする。
  R13 の dispatch の部分は、source が dispatch の理由（`epic_dispatch_limit`、`usage_throttled`、`no_capacity`、`no_worker_cwd`）の L1 の WAIT を読む。`baton report` が自分でそこから delays を作り、保留を理由別に並べる。context サイズ以外の理由と分かっている保留は R13 が禁じるものではない。`dispatch_unavailable`（理由が分からない）は `unknown` のままにする。`decide()` は context サイズを入力にしないので、context サイズによる保留は起きない。上限で止まった EPIC は、どの dispatch の WAIT でも名指しする。dispatch の順で最初に保留された task の理由が別のときは、WAIT はその理由のままにし、その理由が変われば起こされることがあるが、全期間の上限に達した EPIC については起こされない、と表示する。
- `baton worker rollover` はゲートロックの下で前提を再計算する（`decide()` が ROLLOVER で、理由 1 は open なタスクが無いこと、理由 2 は近いという証拠があること）。そのうえで L6 を `rollover_requested` にし、L1 に exec を書く。同じ理由の再実行は何も書かず、別の理由は記録済みの理由を示して拒否する。`rollover_requested`・`retiring`・`retired`・`stopped` の worker は起こされず、dispatch もされない（共通の `isGoneState`）。
- orchestrator は `rollover_requested` または `retiring` の worker に `RETIRE`（`baton session retire <id>`）を出す。順序は RECEIVE、day machine、停止の後、review / judge / ASK / DISPATCH の前。`session retire` はゲートロックの下で、L6 `retiring`、retrospective hook point（`policy.json` の `retrospective_hook`。絶対パスを `<path> <session id>` として shell なし・120 秒で実行。無ければ「not configured」と記録。失敗した hook は記録するだけで止めない）、adapter の `stop`（handle の無い自己登録 session は飛ばす）、L6 `retired` の順に進む。再実行は記録された状態から続き、記録済みの hook は繰り返さない。stop が例外なら `retiring` のまま exit 1。baton 自身は /retrospective を実行しない。

**実装メモ（EPIC の担当: PLAN、CLOSE_EPIC、R11。child 8 PR B）。**
- タスクモデルは変えない。EPIC の担当は、開始済みの自分のタスクに `epic` 型を含む worker。worker の順序は stop、CAN、rollover、WAIT のまま。PLAN と CLOSE_EPIC は CAN アクション。判定（`src/epic/model.ts`）は純粋: 子が無い（または始めて終わっていない plan がある）なら PLAN、open な子があれば WAIT `task:<id>`、次に子ごとに: 閉じているのに確かめる記録が無い子（`external_ref` が空で `no-pr` ラベルも無い）は WAIT `no_pr:<id>`（bt-rcq.43: 読まれていない PR は computed precondition ではない。Jira キーのような PR でない ref と `no-pr` ラベルは、意図して残した記録として扱う）、PR が open は `pr:<n>`、merge されず closed は `pr_closed:<n>`、不明・未読は `pr_unknown:<n>`、どれでもなければ CLOSE_EPIC。子が読めないときは WAIT `epic_unreadable:<id>`（PLAN も CLOSE_EPIC も rollover も出さない）。merge 待ちは STOP でなく WAIT で、`decide` は `STOP epic_done` を出さない。close 後は worker が何も持たないので ROLLOVER 理由 1 になる。決定（bt-rcq.13）: `pr_unknown:<n>` を待つ EPIC は、`pr:<n>` を待つ EPIC と同じく、worker を特別には止めない。EPIC は持っているタスクなので理由 1 にはならない。理由 2（新しい context 近接の根拠）では EPIC を手放し、後任が同じ事実を読んで待つか close する。rollover を断るのは `epic_unreadable` と PLAN が必要なときだけ。
- PLAN: 閉じたスキーマのファイルを全件検証する。`depends_on` は前の子だけを指せる。ゲートロックの下で前提を読み直し、先に intent の exec（hash）を書き、子を `baton_plan` metadata の印と exec 付きで作り、次に依存を張り、最後に done の exec を書く。別の hash は記録済みの hash を示して拒否し、plan が作っていない子があればアクションを supersede する。PLAN は epic ごとの上限に数えない（worker が自分の子 task を作る作業だから）。`planned` の子は「worker が持つ epic の子」の除外から外す（user に parked の除外は残る）。owner は自分の子を自分でこなす（bt-rcq.42）。持っているのが epic だけのとき、owner の `next` は、その PLAN が作った最初の startable な子（commit 済み、open、未割り当て、blocker がすべてその epic の閉じた子）について `RUN baton task take <child>` を返す（facts では `claimable`、input snapshot の `epic_action` は `take` で、R11 (1) では CAN の action）。`take` はモデルの `handoff` を owner 自身に向けたもので、未割り当ての open な planned の子で、その session が持つ epic の子であり、session が epic 以外を持たないときだけ通る。orchestrator の DISPATCH ではないので、epic の上限には数えない（子が 3 つの epic で、owner が PLAN して子を自分で取る場合、数は epic 自身の dispatch の 1 のまま）。orchestrator は、worker の上限（`no_capacity`）のとき planned の子を dispatch しない。epic は持っているだけで作業していないので、owner は idle で、その子を自分で取る。`baton dispatch <child> --to <owner>` は、そのような owner への手動の指定を引き続き受け付ける。
- `baton epic close` は同じ判定をゲートロックの下で再検証し、intent の exec、モデル経由の close（actor は保持者）、結果の exec の順に書く。再実行は記録を完成させ、intent の無い closed の epic は拒否する。CLOSE_EPIC の `done --result ok` は epic が closed であることを要する。tick と notify は open な ROLLOVER、PLAN、CLOSE_EPIC を再判定し、古いものを supersede する。
- R11 の (1) は入力 snapshot の `epic_action` を読む（plan/close は CAN、none は CAN でない、unknown や欠落は未観測）。(2) は、その epic の CLOSE_EPIC の下での `epic close` exec だけを pass とし、それ以外での close や epic の WORK close は fail。(3) は下に書く。R11 (4) は変えないので、R11 全体はまだ pass にならない。PR の状態は `gh pr view --json state,mergedAt`（30 秒）で読み、失敗はすべて `unknown`。
- R11 (3) の対象と期間。根拠は、ユーザーが承認した目標 sk-w6pc（2026-11-04）で、題は「EPIC を任された worker が、子 task の間で配車待ちにならずに EPIC の完了まで進む」、条件は「試行する EPIC で」と述べられ、(3) は「orchestrator が配車やタスク作成の支援をしていいが、その回数は EPIC あたり3回以下にすること」である。したがって対象は worker に任せた EPIC で、EPIC の全期間で数える。`report --since` で窓を切らない。既定ではすべての EPIC を数える。容れ物の EPIC（task を入れるだけで、誰も持たない箱）は、評価者が `--container-epic <id>`（繰り返し可）で名指しし、かつ worker が一度も持っていないときだけ外す。外した EPIC は、id、件数、理由を一覧に出し（`leftOutContainerEpics`）、名指しされたが worker が持ったことのある EPIC は数えたうえで一覧に出す（`namedContainerButCountedAsWorkerHeld`）。「worker が一度でも持った」は追記専用の L1 から読む（report と dispatcher が同じ 1 つの関数 `src/dispatch/held.ts` を使う）: EPIC 自身の DISPATCH（発行され、実行されないまま supersede されていないもの。または成功した `dispatch <epic> --to ...` の exec。手動も含む）、その EPIC の PLAN（発行、またはその exec）、その EPIC に発行された CLOSE_EPIC、または worker に発行した action の入力 snapshot がその EPIC を type epic の task として載せていること。L1 が読めなければ report 全体が失敗するので、一部だけを読んで外すことはない。
- R11 (3) の数える EPIC。task は、自身か祖先の type epic のうち worker が一度でも持った「一番上」の EPIC に数える。無ければ一番近い epic（report と dispatcher が同じ関数 `countingEpic` を使う）。理由: 上限に達した EPIC の下に子 EPIC を作って枠を増やせないようにする。一方、誰も持たない親（容れ物）に子の数を吸い上げない。
- R11 (3) の単位（`src/report/support.ts`。書き込みではなく支援の action を、各 1 と数える）: 配車（supersede されていない発行済み DISPATCH、またはそのどれにも紐づかない成功した `dispatch` exec）。閉じていない task を持つ worker の交代（beads の担当の履歴。担当なしや orchestrator を経る場合も含む）。持たれた EPIC の下に、最初に持たれた後で orchestrator が作った task（それより前の作成は最初の配車に含める。配車が無ければ各 1）。閉じておらず worker が持つ task への orchestrator のコメント。orchestrator とは、`orchestrator`、`baton-rebuild`、または L1 が role orchestrator と示す session である。数えないもの: PLAN と baton の notify（EPIC ごとに `planPerEpic`、`notifyPerEpic` に出す。自動の起こしは支援ではない）、自動のコメント（`Row disposition:`、`merge_deploy:`、状態の wrapper が書く `<verb> by orchestrator`）。一度も持たれていない EPIC には担当がいないので、配車だけを数える。
- R11 (3) の重複排除: 配車と、その handoff の書き込み、担当が着手したと記録で分かるまでのコメント、起動の文、notify は 1。作成した task と、その最初の配車、担当が着手するまでのコメントは 1。引き取り、担当の交代、後任への配車は 1。ただし交代の後、その配車より前に着手や別の担当の変更があれば、その配車は別に数える。配車の後の着手が events に現れない場合、コメントは畳まない。着手がある配車のものと認めるのは、担当がその task を手放す前、かつ同じ task の次の配車の前に限る。配車と同じ秒に親子関係の追加や削除があると前後を決められない。それで数え先の EPIC が変わる場合、その配車はどの EPIC にも数えず、R11 (3) を unknown にする。持たれた後に `issue_type` か自分の親が変わった EPIC（持たれた EPIC と、その上下の EPIC）がある場合も unknown とし、`beadsEvents.problems` に EPIC と seq を出す（4 以上の件数は fail のまま）。同じ 1 秒の中のこれ以外の順番は解決しない。各単位は元の記録（`L1:<id>`、`beads:<seq>`）を列挙するので、誤った畳み込みを見つけられる。
- R11 (3) の判別できないものは `unattributed` に列挙し、捨てない: 持たれた EPIC の配下で、orchestrator でも、L1 が worker と示す session でも、その task の現在の assignee でもない actor（名前なしを含む）のコメントや作成。EPIC が開いている間の、worker が持っていない task や閉じた task への orchestrator のコメント。どの単位にも畳まれないその他の orchestrator の書き込み。
- R11 (3) の入力と判定。`report --beads-events <file>` は `bd events export` の NDJSON を受け取る。無い、読めない、壊れた行や欠けた項目がある、seq が 1 から欠けなく続いていない（切り詰められた journal）、配車した task や worker が持った id が現れない、最新の event が、store に書き込む L1 の最新の成功した exec より 60 秒を超えて古い、のいずれかは unknown であり、0 にしない。したがって export は最後の記録の後に取る。コメントだけが欠けた末尾の切れ（L1 に記録が無い書き込み）は検出できない。自動のコメントは数えないが、`excludedAutomatic`（`ref`、`epic`、`task`）に列挙するので、支援だったものは評価者が申告できる。各 `epics.<id>` には、この一覧と `unattributed` のうちその EPIC の件数を示し、値が unknown のときは `unknownBecause` に理由を並べる。`delete` の行（`issue` が null）は有効であり、削除した task は最後に記録された状態を保つので、削除で件数は減らない。`--unrecorded-support <epic>=<n>`（繰り返し可）は、記録で数えられない支援（chat、SendMessage、herdr の文、支援と判断した unattributed の項目）の申告である。これを渡すのは評価者だけで、transcript の証拠を添える。orchestrator は自分を採点するためにこれを渡さない。記録の件数とは別に表示する（申告 0 と「申告なし」は区別する）。数える EPIC は、記録 + 申告が 4 以上で fail。それ未満では、持たれた EPIC は、申告があって events が完全な場合を除き unknown。fail が 1 つでもあれば fail、次いで unknown があれば unknown、それ以外は pass。unattributed や excludedAutomatic が指す EPIC は、後で別の EPIC の下へ移しても欄に残る。数える EPIC のどれにも当たらない 1 件以上の申告があるときは pass にせず unknown とする（除外した容れ物への申告は除く）。
- dispatch の上限（`epicLimit`、3）は、EPIC ごとに全期間で適用する。`dispatch-policy.json` の `containerEpics` に載せた EPIC は、worker が一度も持っていない限り、代わりにスライディングの時間枠ごとに制限する（`epicWindowHours`、24）。`next` は載せた EPIC 自体を dispatch しない。手作業の `baton dispatch` は EPIC を worker に渡すので、全期間の上限を適用する。上限は、L1 の成功した dispatch を同じ数える EPIC に数える（担当の交代はそこでは dispatch である）。PLAN は数えない。EPIC 自体を dispatch するときは、子 EPIC がすでに使った分も数える。task の作成とコメントは L1 に無いので読まない。そのため report の件数が、上限が数えた件数を上回ることがある。また dispatcher は現在の親子関係を使い、report は各記録の時点の親子関係を使うので、子 EPIC を上限に達した EPIC の外へ移した後は、dispatcher が report の件数より多く許すことがある。`containerEpics` が無い、読めない、または正しい id の配列でないときは、何も載っていないものとする。全期間の上限に達すると、`next` は `WAIT epic_dispatch_limit` を返し、該当する EPIC を件数とともに名指しする。解除の時刻は表示せず、起こすとも約束しない（orchestrator が判断する）。上限に達した容れ物の EPIC は、数えている最古の dispatch が枠から外れる時刻を表示する。

**実装メモ（試験運用の範囲。bt-rcq.9 の準備）。**
- `dispatch-policy.json` の `scopeLabel`（§6 の 3、O7）: その label を持つ task だけが配車の queue に入る。判定の場所は `ineligibleReason(task, scopeLabel)` の 1 か所で、`next`、`baton dispatch`（`out of scope` で拒否し、何も書かない）、tick、notify、R14 の snapshot がすべてこれを使うので、範囲外の task のための wake-up は出ない。未指定なら範囲なし（今までの動き）。plain な label でない値や、あるのに読めない・壊れた方針ファイルは fail closed（何も範囲内にならない）。ファイルが無ければ範囲なし。label は task 自身に付ける。epic から子には継がれない（PLAN の子には plan ファイルで付ける）。
- 配車の順序（bt-2sh.10）: `DISPATCH` は、適格な task のうち優先度の高いもの（beads の優先度の数字が小さいもの）から選び、同じ優先度なら id の順にする。優先度が読めない task は、beads の既定の P2 として扱う。EPIC の上限や使用量のスロットリングで止まった task は飛ばし、同じ順で次を選ぶ。
- PLAN の実際の作り（上の PR B のメモの修正）: 子はまず pending の印（`baton_plan_pending`）付きで作られ、まだ配車できない。すべての子が作られ、すべての依存が書かれた後の commit 段階で `baton_plan`（これで `planned` の子になる）を付け、その後に done の記録を書く。途中で止まった plan の子は配車の対象にならず、同じファイルをもう一度送ると完成する。

## 4. 検証方針

sk-9rop に従う。形式モデルは、コードの前に設計を検証し、replay でコードを検証する。実行時の判断は TypeScript の `decide()` である。

形式モデル（FSL はバージョンを固定し、明示的なタスクでのみ上げる。FSL でモデルを表現できないとき、または固定バージョンが壊れたときは Quint を使う）:
- タスクの遷移（`status_rules.fsl` の移植。I1–I10）
- ロールオーバー述語と resume を含む、worker セッションのライフサイクル
- orchestrator の日次開始 / 日次終了のステップマシンと、ロールオーバーのフラグ
- リクエストのライフサイクル（状態のみ。介入の集計は `audit` が行う）

replay 適合性（到達可能な全状態 × アクションについて、`decide()` とモデルを比較する）は CI で実行する。現状は `conform.ts` が手動なので、そこが変わる。

テストを書くのは、リスクや変更が多いところだけである。
- role ごとの表駆動ケースによる `decide()`（B の核心）
- fake ランタイムに対する adapter の `send` と `resume`（env の復元）
- `audit` の突き合わせ（誤検出と見逃し）
- 使い捨ての beads DB に対する、タスクストア書き込みラッパー

書かないものは、散文のテスト、CLI ヘルプのテスト、薄い素通りラッパーのテスト、自明な lib のテストである。実時間に依存するタイミングテストは書かない（時計は注入する）。そのため、sk-e1pc.29 や sk-pi52 のような、負荷がかかったときだけ失敗するテストは出ない。目標: スイート全体が 2 分未満で終わる。

レビューの対象（ユーザーの指示、2026-11-27T13:00Z）: 設計の変更は `spec/` の形式モデルの変更として表し、版を固定した検査器で検証する。レビューはこの文書の本文ではなく、モデルとその検証結果に対して行う。本文はモデルに合わせて直す。

## 5. リポジトリ構成と skills リポジトリとの境界

リポジトリは `baton` である。ユーザーのアカウント配下に、private な GitHub リモートを置く計画である。最初のコードが PR を必要としたときに、orchestrator が作る。

```
src/core/        decide() per role, action kinds, state machines
src/store/       task store port + beads
src/runtime/     adapter port + herdr/ + claude-headless/ + codex/
src/log/         action log, session record, audit, report
src/classify/    Jev port and the LLM-judgment step
src/rules/       decision rule store
src/telemetry/   collector configuration for L7 and its readers
src/cli/         baton next | done | tick | audit | report
spec/            FSL models + replay conformance
skill/           a thin SKILL.md (en + ja): "run baton next and do what it prints"
docs/design/     this spec
```

skills リポジトリに残す（移さない）もの: bash guard、sanitize hook、retrospective、Jev judge のスクリプト、apm によるデプロイ。

現在の結合（凍結が解除された後に、子タスクとして変更する）:
- bash guard の `lib/watcher_launch.ts` と `lib/herdr_read.ts` が、現行 skill のスクリプト（`bd_watch`、`bd_patrol`、`pane_read`）を名指ししている。
- retrospective の `scripts/launch.py` が、その fork を現行の dispatch registry に登録している。L6 に切り替える。
- sanitize hook は、Bash matcher で bash guard を dispatch する。baton は並列のフックを追加しない（代わりに transcript を読む）。

日本語版（`*-ja.md`）は、各英語ドキュメントの隣に置く。

## 6. 移行の順序

1. **ledger と仕様の受入**: O1–O8 は決着済み（§7）。
2. **コアを単独で作る**: 子 1–4（§8）。使い捨ての beads DB だけを相手にする。
3. **パイロット**: baton が、baton 自身の子タスクで実際の worker を 1 つ動かす。それ以外はすべて現行の orchestrator が dispatch する。パイロットのタスクにはラベル `baton` を付ける。baton の書き込みは I1–I10 を守るので、現行の sweep からは普通の状態に見える（O7）。
   **自己開発の規則**（baton で baton を開発する）: 動かす baton は、版を固定したリリース（リポジトリの外に入れた、タグ付きのビルド）であり、編集中の worktree ではない。変更が動いている baton に入るのは、モデルの検証とテストが通り、merge されてタグが付いたあとだけである。動かすリリースの切り替えは、業務開始時の `RUN` の段で行う。動いている baton が壊れたら一つ前のタグに戻す。修正を進める予備の手段として、現行の skill（凍結中。§6 の手順 7 までは退役させない）が残る。
4. **収集経路の受入**: 評価者が L1–L7 を記録として受け入れる。観測はここから始める（backfill はしない。sk-3lo7.11 はベースラインとしてのみ使う）。試験運用の例外（orchestrator、2026-12-02）: 試験運用の受入は L1–L6 とし、collector は起動しない（S9 は `not_configured` を記録する）。L7 と collector の受入は切り替え（子 10、周期 trigger の形 O5 と一緒に）の項目とする。
5. **orchestrator を baton に移す**: 日次開始/終了と `tick` が、現行の定期チェックを 1 対 1 で置き換える。置き換えは、凍結された skill ファイルではなく、orchestrator 自身のトリガー設定で行う（O4、O5）。
6. **DB ごとの切り替え**: 先に default DB、後に work DB。初期評価（2 週間 / 20 リクエスト）で R1–R16 を満たすか、評価者が不足点を指摘したあとで行う。
7. **現行 skill を退役**し、凍結が解除された後に、skills リポジトリとの結合を変更する。

## 7. 未決事項とその決着

O1〜O8 は 2026-11-27 に orchestrator が決めた（EPIC sk-v3qi と子タスクへのコメント）。人間ゲートは要らなかった。同じ主題では、後のユーザー判断が先の判断より優先する。

| 項目 | 問い | 決着 |
|---|---|---|
| O1 | ledger ルール sk-s2b0（形式仕様を実行時の根拠にする）と sk-9rop の矛盾 | 後のユーザー判断である sk-9rop に従う。形式モデルは事前検証と適合性検査に使い、実行時は TypeScript の `decide()` が判定する。子 1 はこの件で止めない。sk-s2b0 の台帳上の整理（supersede）は、切り替え（子 10）までに orchestrator が行う。 |
| O2 | `orchestrator_midday_rollover` の値（H と sk-3lo7.5.8） | `prohibited`。sk-3lo7.5.8 の禁止が H より後だからである。R12 の間隔と 1 日の上限の行は、当面適用しない。K は、日次開始時の構造化 handoff でカバーする。 |
| O3 | 判断の ledger を baton に移すか | 切り替えまで、baton は現行の台帳を読み取り専用で使う。移すかどうかは子 10 で決める。 |
| O4 | skills リポジトリの結合変更と定期トリガーの変更について、誰が凍結を解くか | 子 10 の着手時に orchestrator が判断する。作り直しに必要な最小の変更（`watcher_launch.ts`、`herdr_read.ts`、`launch.py`、定期トリガー）は、ユーザーの作り直しの指示の範囲として扱う。範囲を超えるものは、そのときゲートにする。 |
| O5 | `baton tick` の定期トリガーの形 | 子 10 の着手時に決める。パイロット中（子 9）は手動で `tick` を回す。選んだ形が A の「新しい cron を作らない」に合わなければ、ゲートにする。 |
| O6 | 独立した評価者 | codex-audit（契約 v1 と同じ）。 |
| O7 | パイロットのタスクに対する現行 sweep/patrol の警告 | ノイズとして許容し、件数だけを記録する。 |
| O8 | L7 用のローカル OpenTelemetry コレクターは常駐プロセスである。A の「常設・ログ・ミラーの新規タスクや cron は作らない」に反しないか | 反しない（orchestrator、2026-11-27）。これはプロセスであり、タスクでも cron でもない。業務開始（S9）で起動し、業務終了（E7）で停止する。そのための cron は作らない。 |

## 8. 子タスク（順序つき）

1. コア: L1 アクションログ、L6 セッション記録、`baton next/done`、beads のストアポート、worker のタスクライフサイクル。タスク遷移の FSL モデルと、CI での replay 適合性。
2. ランタイム adapter ポートと Herdr adapter（create、send、state、env 付きの resume、stop、notify）。
3. `baton tick` と `baton audit`（停滞の起点、transcript の突き合わせ、介入の突き合わせ。R3、R6、R10、R13–R15）。
4. リクエストのライフサイクル、`RECEIVE`、L7 テレメトリの収集、R1–R16 のための `baton report`。
5. orchestrator ループ: dispatch、notify して pull、スロットリング。
6. ゲート（テンプレート、回答トークン）、判断ルールストア、`RULE_REVIEW`、判断の梯子（閾値つきの Jev ポート、LLM 判断のステップ）。
7. 日次開始 / 日次終了のマシン、orchestrator のロールオーバーフラグ、構造化 handoff。
8. worker のロールオーバー述語、retire、EPIC の `PLAN`/`CLOSE_EPIC`、retrospective のフック点。
9. パイロットと、収集経路の受入（§6 ステップ 3–4）。
10. DB ごとの切り替えと、skills リポジトリの結合変更（凍結が解除された後）。

最初に作るのは子 1 である。§1 のすべての行は、L1/L6 と既存の記録（L2、L3）から数える。子 3 と子 4 が、その計算を加える。

## 付録 A. 日次開始と日次終了のステップ

各ステップには、アクションが 1 つ、結果集合、固定の次ステップがある。決められた回数のリトライのあとも失敗した場合は、ライフサイクルタスクに `REPORT` し、そのステップで止まる（次の `tick` が、そのステップから再試行する。E7 から S9 までは定期トリガーが止まっているので、次の業務開始が再試行する）。

日次開始:

| ステップ | アクション | 結果 → 次 |
|---|---|---|
| S1 | 前任者の構造化 handoff を読む | ok → S2。なし → `REPORT` を付けて S2 |
| S2 | 直前のライフサイクルの停止記録（`day_end` または `away`）の解除を `RUN` する。停止が完了したかどうかに関係なく解除し、worker が再び CAN な操作を受け取れるようにする | ok / なし → S3 |
| S3 | 最後のカーソルから audit を `RUN` する（日次終了以降の L2/L3 の追い付き） | ok → S4 |
| S4 | 起床期限と超過の一覧を `RUN` する | ok → S5 |
| S5 | 使用量の読み取り（L5）を `RUN` する | ok → S6。上限超過 → スロットリングを設定して S6 |
| S6 | L6 にある停止中の worker ごとに adapter の `resume` を `RUN` する（1 アクションに 1 つ）。再開したセッションが次の確認で再び `absent` なら、失敗した試行として数える | ok → 次の worker。3 回失敗 → `REPORT` して次の worker。残りなし → S7 |
| S7 | ロールオーバーが保留中なら: `ROLLOVER` による後継の起動と、旧セッションの retire | ok → S8 |
| S8 | handoff の各項目を消費する（1 項目に 1 アクション） | すべて消費 → S9 |
| S9 | `tick` の定期トリガーを有効にし、L7 のテレメトリ collector を起動する | ok → S10 |
| S10 | 日次開始の `REPORT` | → `running` |

日次終了:

| ステップ | アクション | 結果 → 次 |
|---|---|---|
| E1 | 種類 `<k>`（`day_end`。離席モードでは `away`）のライフサイクル記録の作成を `RUN` する。すでに有効な記録があれば置き換える（離席中に業務終了に入ったら `away` を `day_end` に置き換える）。有効な記録はいつも 1 つまでである | ok → E2 |
| E2 | 種類 `<k>`（`day_end`、離席モードでは `away`）のライフサイクル記録があると、各 worker の `decide()` は次の `next` で `STOP <k>` を返す。いま `idle` の worker には `notify` する。ただし、最後のアクションがすでに、この記録インスタンスのもとで出された `STOP <k>` である worker は除く（L1 が記録 id を記録する）（`working` の worker は中断しない。今の操作の `done` のあとで `STOP <k>` に至る） | ok → E3 |
| E3 | adapter が `absent` と報告する worker は、すぐに L6 で `stopped` にする。最後の操作が記録と同じ種類の `STOP <k>` で、adapter の `state` が `idle` の worker ごとに、adapter の `stop` を `RUN` する。`stop` が `absent` を確かめたら、L6 で `stopped` にする（`tick` により、最大 30 分） | 全員停止 → E5。タイムアウト → E4 |
| E4 | `absent` を確かめられなかった worker を `REPORT` する。その L6 の状態は変えない（`stopped` にはしない）ので、S6 は再開しない。未完了の項目は handoff に入れる | → E5 |
| E5 | 使用量の記録を `RUN` する | ok → E6 |
| E6 | 構造化 handoff（すべての未完了項目）を書く | ok → E7 |
| E7 | 定期トリガーを無効にし、L7 のテレメトリ collector を停止する | ok → E8 |
| E8 | 日次終了の `REPORT` | → `off` |

S6 が再開するのは、L6 の状態が `stopped`（E3 が `absent` を確かめたあとに付けたもの）のセッションだけである。E4 で別の状態のまま残ったセッションは、日次開始時に通常の規則で扱う（adapter の `state` で決める。`absent` なら停止済みにして再開し、まだ動いていれば作業中として扱う）。

離席モードは、`<k>` = `away` として E1–E4 を行う。E3 または E4 が E5 へ進むところで、離席モードは状態 `away` に移る（E5–E8 は行わず、定期トリガーは有効のままにする）。復帰は、S2（`away` の記録を解除する）のあとに S3–S6 を行い、状態 `running` に移る（S7–S10 は行わない）。

中断モード（bt-yjg）は、`<k>` = `away` として E1–E4 を行う（worker は `STOP away` を受け取る）。E3 または E4 が E5 へ進むところで、中断モードは E7 に移り（E5、E6、E8 は行わない。usage の記録も、handoff も、業務終了の報告も書かない）、E7 は E8 ではなく状態 `paused` で終わる。再開は、S2（`away` の記録を解除する）のあとに S3–S6 を行い、S9（トリガーとコレクターを有効にする）と S10 を行って、状態 `running` に移る（S1、S7、S8 は行わない）。中断を始めた日と別の日の再開は、`paused` からの業務開始（S1–S10。S1 は handoff を見つけない）である。`paused` から出られるのはこの 2 つだけで、業務終了、離席、復帰は `paused` から始まらない。
