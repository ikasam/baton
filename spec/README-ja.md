# baton 形式モデル (FSL)

English: [README.md](README.md)。このモデルは
[docs/design/spec.md](../docs/design/spec.md) の状態機械 (3.1、3.2、3.3、4 と
付録 A) を表す。§4 の方針により、設計変更はこれらのモデルと検証結果への変更として
表し、本文はモデルに従う。

## 固定するチェッカー

`fslc 4.12.0` (verifier fslc-rust 4.12.0、solver Z3 4.16.0.0)。確認は
`fslc version`。更新は明示的な task でのみ行う。

## ファイル

| ファイル | モデル | spec |
|---|---|---|
| `task.fsl` | task 遷移。現行 skill の `status_rules.fsl` の移植 (I1-I10、I5 は未使用) | 3.2 Task |
| `lifecycle.fsl` | orchestrator の day start / day end / away / return と worker session 2 つ。停止レコード、`decide()`、notify、adapter stop、rollover | 3.1、3.2、3.3、付録 A |
| `request.fsl` | request のライフサイクル (状態のみ) | 3.2 Request |
| `results/` | コマンドの生出力 (各ファイルの 1 行目が実行したコマンド) | |
| `results/lifecycle-mutation-variant.fsl` | mutation 実行用に `lifecycle.fsl` から派生 (既知の制限を参照) | |

モデルごとに 1 ファイル。分割も統合も不要だった。

## 実行方法 (リポジトリのルートから)

```
fslc check spec/task.fsl
fslc verify spec/task.fsl --depth 10
fslc verify spec/task.fsl --engine induction          # 無限深さの証明
fslc mutate spec/task.fsl --depth 10 --max-mutants 2000

fslc check spec/request.fsl
fslc verify spec/request.fsl --depth 12
fslc verify spec/request.fsl --engine induction --depth 12
fslc mutate spec/request.fsl --depth 12 --max-mutants 2000

fslc check spec/lifecycle.fsl
fslc verify spec/lifecycle.fsl --depth 34             # 約 2 分。深さ上限つき。到達可能性の証跡を含む
fslc verify spec/lifecycle.fsl --engine induction --depth 10 \
  --exclude-property R_i_day_end_then_running --exclude-property R_i_away_state \
  --exclude-property R_i_away_return_running --exclude-property R_i_e3_timeout_e4 \
  --exclude-property R_i_timeout_then_off --exclude-property R_i_stop_reached \
  --exclude-property R_i_worker_rollover --exclude-property R_g_rollover_when_allowed \
  --exclude-property R_e3_absent_worker_waits                # 全 invariant の無限深さの証明
fslc mutate spec/results/lifecycle-mutation-variant.fsl --depth 9 --max-mutants 120
```

variant は `lifecycle.fsl` を `type W = 0..0` (worker 1 つ) にし、
`R_i_day_end_then_running` の行を削除したもの (既知の制限を参照):
`sed -e '/R_i_day_end_then_running/d' -e '/R_i_away_return_running/d' -e '/R_i_timeout_then_off/d' -e 's/type W = 0..1/type W = 0..0/' spec/lifecycle.fsl`。

## 性質、spec の節、結果

結果の凡例: **proved** = 帰納法による無限深さの証明、**bounded** = 指定の深さ
までに違反なし (BMC)、**witnessed** = N ステップで到達可能。
生の出力は `results/<model>-<command>.txt`。

### task.fsl

| 性質 | spec | 結果 |
|---|---|---|
| I1 hooked / in_progress は agent が assignee | 3.2 Task | proved (induction)、bounded 10 |
| I2 user の task は open / blocked / deferred | 3.2 Task | proved、bounded 10 |
| I3 needs-reply は user が保持 (open / blocked / deferred) | 3.2 Task | proved、bounded 10 |
| I4 open な blocker があれば blocked | 3.2 Task | proved、bounded 10 |
| I6 open の保持者は誰でもない、または user | 3.2 Task | proved、bounded 10 |
| I7 closed は needs-reply でない | 3.2 Task | proved、bounded 10 |
| I8 user の deferred task は日付つき | 3.2 Task | proved、bounded 10 |
| I9 snoozed は deferred のみ | 3.2 Task | proved、bounded 10 |
| I10 保持者の記憶は、誰も持たない保留中・起床後の task のみ | 3.2 Task | proved、bounded 10 |
| AUX_wake_to_agent (補助: 記憶された保持者は agent) | なし | proved。induction を閉じるためだけに追加 |
| 到達可能性 R_confirm_asked、R_feedback_closed、R_unblock_window、R_user_blocked、R_user_snoozed、R_user_unblock_window | 3.2 Task | witnessed (2-3 ステップ) |

### lifecycle.fsl

| 性質 | spec | 結果 |
|---|---|---|
| (a) `P_a_stopped_absent`、`P_a_mark_confirmed`: L6 で stopped になるのは adapter が absent を確認した後だけ | 付録 A E3、E4 | proved、bounded 34 |
| (b) `P_b_resume_stopped`: S6 は stopped の session だけ resume | 付録 A S6 | proved、bounded 34 |
| (c) `P_c_running_no_record`: running なら停止レコードなし | 付録 A S2 | proved、bounded 34 |
| (d) `P_d_tick_can_only`: tick は decide() が WAIT / STOP の worker に notify しない。`P_d_notify_idle`: notify は idle の worker にだけ | 3.1 tick、notify、E2 | proved、bounded 34 |
| (e) `P_e_away_skips_e5`、`P_e_away_state`: away では E5-E8 を実行せず `away` で終わる。`P_e_return_path`、`P_e_return_no_s1_s7`: return は S2..S6 のあと running | 付録 A away / return | proved、bounded 34 |
| (f) `P_f_stop_bounded`: レコード設定後、worker は自分の 2 ステップ以内に STOP k へ達する | 付録 A E2 | proved、bounded 34 (安全性のみ。制限を参照) |
| (g) `P_g_no_midday_rollover`、`P_g_rollover_no_record`: flag が prohibited の間は `rolling_over` にならない | 3.2 Orchestrator | proved、bounded 34 |
| (h) `P_h_roll_no_can`: CAN action がある、レコードがある、または理由 1・2 のどちらもないときに worker rollover しない | 3.2 Worker session | proved、bounded 34 |
| `P_trig`: running で trigger 有効、E8 で無効 | 付録 A S9、E7 | proved、bounded 34 |
| (i) `R_i_day_end_then_running` (通常の day end、day start、全 worker active) | 付録 A | witnessed |
| (i) `R_i_away_state`、`R_i_away_return_running` | 付録 A away / return | witnessed |
| (i) `R_i_e3_timeout_e4`、`R_i_timeout_then_off` (E3 timeout、E4、E5-E8、off) | 付録 A E3、E4 | witnessed |
| `R_i_stop_reached`、`R_i_worker_rollover`、`R_g_rollover_when_allowed` (flag が allowed なら rollover 可能) | 3.2 | witnessed |
| `R_e3_absent_worker_waits` (STOP k の前に absent になった worker は timeout まで E3 を止める) | 付録 A E3 | witnessed。spec の欠陥を参照 |

`AUX_*` の invariant (phase ごとの trigger / レコード、retry、lag) は帰納法の
証明のための補助で、spec の性質ではない。

### request.fsl

| 性質 | spec | 結果 |
|---|---|---|
| `Q_due_kept`、`Q_crit_kept`、`Q_replan_keeps_due`: rejected -> planned で元の due と criteria を保つ | 3.2 Request | proved、bounded 12 |
| `Q_terminal_from_awaiting`: accepted / rejected は awaiting_acceptance からのみ | 3.2 Request | proved、bounded 12 |
| `Q_edges`: spec にある辺だけが存在する。作成は `receive` のみ | 3.2 Request | proved、bounded 12 |
| `Q_wh_counted`: waiting_human への遷移は毎回数える (R3) | 3.2 Request | proved、bounded 12 |
| 到達可能性: accepted、rejected、reject してから replan、waiting から working、reject-replan-accept | 3.2 Request | witnessed |

## mutation の結果

| モデル | コマンド | 判定した mutant | killed | kill rate |
|---|---|---|---|---|
| `request.fsl` | `mutate --depth 12 --max-mutants 2000` | 235 (全数) | 217 | 92.3 % |
| `task.fsl` | `mutate --depth 10 --max-mutants 2000` | 711 (全数) | 267 | 37.6 % |
| `lifecycle.fsl` (variant) | `mutate --depth 9 --max-mutants 120` | 1966 のうち 120 | 56 | 46.7 % |

数字の読み方:

- `request.fsl`: 生き残り 18 個は境界のみの mutant (型の範囲、カウンタの上限) と
  等価な mutant (初期値、冗長な `prev` の書き込み)。
- `task.fsl`: I1-I10 は状態の形に関する invariant。生き残りの大半は、誰が操作して
  よいか・事前条件 (`close`、`drop`、`start`、`release`、`takeback`、`undefer`、
  `wake` など) の変更で、状態は I1-I10 の中に収まったまま。参照モデルも同じ傾向。
  これらを検出するには遷移単位の性質 (actor の権限) が要るが、spec に記述がない。
  未解決。
- `lifecycle.fsl`: 低い値は性質の弱さを表さない。上限によりソース順の先頭 120 個
  だけを対象にした (1846 個は除外)。その先頭部分は init の値、`env`、`crash`、
  等価な `orch_dies` の phase 置換 (guard は 6 phase の `or`) が大半で、E / S の
  各ステップ action の mutant は抽出されていない。カバーするには `--from` で分割
  するか、上限と時間を増やして実行する。(d) の修正前は `dec()` の mutant を (d)
  で検出できなかったが、修正後は ghost が生の入力を読む。

## 既知の制限と抽象化

- 上限: worker 2 つ (N = 2)。BMC の深さは lifecycle が 34、request が 12。
  invariant は帰納法でも証明した (モデル内で無限深さ)。request は 1 件のみで、
  カウンタは 2 で打ち切る。
- task store は worker ごとの入力 `can`、`held`、`ctx` に縮約し、いつでも変化
  する。adapter state は Absent / Idle / Working のみ (`starting`、`dialog`、
  `exited`、`unknown` はない)。worker session の状態は Active / Stopped で、
  `resuming`、`rollover_requested`、`retiring`、`retired` は別状態にしない。
  rollover は新しい context で同じ枠を再開する動作として表す。
- worker の `decide()` の順序は、停止レコード、CAN action、rollover の理由 2、
  理由 1、それ以外は WAIT と仮定した。停止レコードが CAN action より優先される
  とは spec に明記がない (E2 から読み取れる)。
- `lifecycle.fsl` は証跡を短くするため、running の定常状態から始める (init)。
  `off` からの day start は最初の day end のあとで通る。flag
  `orchestrator_midday_rollover` はどちらの値もとれる (`set_flag`)。性質は
  `prohibited` を前提とする条件つき。R12 の間隔・1 日の上限はモデル化していない。
- timeout (E3、30 分) と adapter の失敗 (stop、resume 3 回) は非決定の選択で、
  実時間は扱わない。
- 性質 (f) は安全性 (自分のステップ高々 2) で、liveness や公平性ではない。
  (b)、(d notify_idle)、(a mark) の `bad_*` ghost は自身の guard を繰り返すため、
  guard の削除は検出するが誤った guard は検出しない。(d tick) と (h) は生の入力
  から計算しており、`decide()` に依存しない。
- `request.fsl`: `due` / `crit` は `receive` の後に書かれないため、それらの
  invariant は構成上成り立つ。`replan` の不具合を mutation で検出するために置く。
  intervention の集計は `baton audit` に残す。
- lifecycle の induction 実行は到達可能性の性質を除く (depth 34 の実行が扱う)。
- lifecycle の mutation: 完全なモデル (worker 2 つ、深さ 34) は 1 回の検証に約
  100 秒かかり、mutation には遅すぎる。mutation は variant (worker 1 つ、深さ 9、
  深い到達可能性 3 件を除去) と 120 個の上限で実行した (fslc はソース順の先頭 120 個
  を取るため、後ろの action の mutant は抽出されない)。2 つの worker が必要な
  mutant (例: E2 の `forall`) は対象外。
- `request.fsl` の生き残りは、境界のみの変更 (型の範囲、カウンタの上限) と等価な
  mutant (初期値、冗長な `prev` の書き込み)。

## 見つかった spec の欠陥・曖昧さ

1. **「CAN」の定義が 2 通りある (3.1 と 3.2、R6、R11)。** 3.1 は CAN action を
   `decide()` が WAIT / STOP 以外で返す action と定義するので、ROLLOVER と
   RETIRE も CAN になる。3.2 の手順 1 は「CAN action があれば rollover しない」、
   手順 3 は「CAN action がなければ ROLLOVER」で、3.1 の定義では循環する。
   モデルは述語の中では「作業の CAN action」(ROLLOVER を除く) を使い、`tick` は
   CAN または ROLLOVER に notify するとした。修正案: 「作業の CAN action」=
   WAIT、STOP、ROLLOVER、RETIRE 以外の action と定義し、3.2 の手順 1・3、R6、
   R11(1) で使う。`tick` が ROLLOVER と RETIRE にも notify することを明記する。
2. **away から day end に入る場合 (3.2 orchestrator、付録 A E1 / S2)。**
   `away -> day_end` が許され、E1 は `away` レコードが有効なまま `day_end` の
   レコードを作り、S2 は「前の」レコード 1 つを release する。レコードが行なら 2 つ
   存在し、S2 は 1 つしか release しない。モデルは変数 1 つで隠している。
   修正案: E1 は既存のレコードを置き換える (または S2 が全レコードを release する)。
3. **すでに absent の worker で E3 が止まる (付録 A E3)。** E3 は最後の action が
   `STOP <k>` で状態が `idle` の worker だけを扱う。`STOP <k>` に達する前に session
   が死んだ worker は `stopped` にならず、day end は 30 分待って E4 に進む。
   証跡: `R_e3_absent_worker_waits` (`results/lifecycle-verify-depth34.txt` の
   5 ステップ)。修正案: E3 は adapter state が `absent` の worker も `stopped` に
   する (E3 が求める確認は既に満たされている)。
4. **停止レコードが CAN action より優先されることが暗黙 (3.2、E2)。** E2 はレコード
   が `decide()` に `STOP <k>` を返させるとし、R11 は `day_end` / `away` を owner の
   「CAN action があるのに STOP」から除くが、3.2 の decide() の順序にはどちらも
   ない。モデルはレコードを最優先にした。修正案: 3.2 の述語に「0. 停止レコードが
   ある -> `STOP <k>`」を足す。

3 つのモデルで失敗した性質はない。欠陥 1-4 はモデル化中に見つけた曖昧さで、
spec が述べる性質への反例ではない。
