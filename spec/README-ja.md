# baton 形式モデル (FSL)

English: [README.md](README.md)。このモデルは
[docs/design/spec.md](../docs/design/spec.md) の状態機械 (1 章、3.1、3.2、3.3、
3.5、付録 A) を表す。§4 の方針により、設計変更はこれらのモデルと検証結果への変更
として表し、本文はモデルに従う。

## 固定するチェッカー

`fslc 4.12.0` (verifier fslc-rust 4.12.0、solver Z3 4.16.0.0)。確認は
`fslc version`。更新は明示的な task でのみ行う。

## ファイル

| ファイル | モデル | spec |
|---|---|---|
| `task.fsl` | task の状態・担当者の遷移。現行の `status_rules.fsl` の移植 (action と I1-I10 は変更なし) に、権限・辺・進行の性質を加えた | 3.2 Task |
| `lifecycle.fsl` | orchestrator の day start / day end / away / return と worker session 2 つ。lifecycle レコード、worker の `decide()` (手順 0 と rollover の述語)、tick / notify、adapter の stop / resume、orchestrator の rollover flag、handoff、L7 collector | 1 章 (R6、R11(1)、R13、R14)、3.1、3.2、付録 A |
| `request.fsl` | request のライフサイクル (状態のみ) | 1 章 (R1-R3)、3.2 Request |
| `routing.fsl` | 判断の段 (decision ladder): rule store、allow list / 計算済みの前提条件、Jev、LLM の判断、人の gate、RULE_REVIEW | 1 章 (R4、R5、R10b)、3.1 decision rule store、3.5 |
| `results/*.txt` | コマンドの生出力。1 行目がリポジトリのルートで実行した正確なコマンド | |
| `results/variants/` | 個別の実行に使う派生モデル (別の開始状態からの liveness、task の mutation 用コピー) | |
| `results/mutation/` | lifecycle の mutation: variant、mutant の生成器と実行スクリプト、集計結果 | |

## 実行方法 (リポジトリのルートから)

名前が `X_` で始まる性質は失敗が想定されている。それぞれ spec または参照ルールの
欠陥を反例つきで記録する (「見つかった欠陥」を参照)。主な実行では名前で除外する。

```
fslc check spec/task.fsl
fslc verify spec/task.fsl --depth 10 --vacuity error \
  --exclude-property X_A3_worker_scope --exclude-property X_A6_feedback_recheck_any
fslc verify spec/task.fsl --engine induction --depth 10 --vacuity error \
  --exclude-property X_A3_worker_scope --exclude-property X_A6_feedback_recheck_any
fslc verify spec/task.fsl --depth 10 --property X_A3_worker_scope          # 想定: violated
fslc verify spec/task.fsl --depth 10 --property X_A6_feedback_recheck_any  # 想定: violated

fslc check spec/request.fsl
fslc verify spec/request.fsl --depth 16 --vacuity error
fslc verify spec/request.fsl --engine induction --depth 16 --vacuity error

fslc check spec/routing.fsl
fslc verify spec/routing.fsl --depth 12 --vacuity error
fslc verify spec/routing.fsl --engine induction --depth 12 --vacuity error

fslc check spec/lifecycle.fsl
# 安全性、無限深さ (すべての invariant と trans)。正確な --exclude-property の
# 一覧 (すべての leadsTo、reachable、X_ の性質) は
# results/lifecycle-verify-induction.txt の 1 行目
fslc verify spec/lifecycle.fsl --engine induction --depth 3 --exclude-property ...
# 到達可能性の証跡と深さ 32 までの安全性 (数分)
fslc verify spec/lifecycle.fsl --depth 32 --exclude-property ...   # results/lifecycle-verify-depth32.txt
# liveness (深さ上限つき。「liveness」を参照)
fslc verify spec/lifecycle.fsl --depth 12 --exclude-property ...   # results/lifecycle-live-running-d12.txt
fslc verify spec/results/variants/lc-e3w-w2-live.fsl --depth 10 ...
fslc verify spec/results/variants/lc-off-w1-live.fsl --depth 14 ...
fslc verify spec/results/variants/lc-away-w1-live.fsl --depth 12 ...
fslc verify spec/lifecycle.fsl --depth 8 --property X_r14_no_repeat_stop   # 想定: violated
fslc verify spec/lifecycle.fsl --depth 8 --property X_r14_any_wake         # 想定: violated

fslc mutate spec/results/variants/task-mut.fsl --depth 10 --max-mutants 5000
fslc mutate spec/request.fsl --depth 14 --max-mutants 5000
fslc mutate spec/routing.fsl --depth 10 --max-mutants 5000
```

`results/task-mutate.txt` は、`results/variants/task-mut.fsl` と同一のコピーを
追跡外の作業ディレクトリに置いて作った。1 行目にはそのパスが出る。

lifecycle の mutation は独自のカタログを使う (「mutation」を参照)。
`results/mutation/` のスクリプトで再生成し判定する。

lifecycle の実行は `--vacuity warn` (既定) を使う。worker が 2 つだとチェッカーの
vacuity probe が状態数の上限に達し、判定ではなく `vacuity_probe_truncated` を返す
ため。lifecycle の性質が空虚でないことは、代わりに到達可能性の証跡で示す。他の 3
モデルは `--vacuity error` で実行する。

## 性質、spec の節、結果

結果の凡例: **proved** = 帰納法による無限深さの証明 (invariant / trans、または
ranking つき leadsTo)。**bounded N** = 深さ N まで違反なし (BMC。leadsTo は
投げ縄形の実行)。**witnessed @N** = N ステップで到達可能。**violated** = 反例を
記録 (想定どおり。`X_` の性質のみ)。生の出力は `results/<model>-*.txt`。

### task.fsl

| 性質 | spec / 根拠 | 結果 |
|---|---|---|
| I1-I4、I6-I10 (I5 は未使用) | 3.2 Task (参照の invariant) | proved、bounded 10 |
| AUX_wake_to_agent (補助) | なし | proved |
| A1 dispatch (新しい保持者に hooked で渡す) は orchestrator だけ | 3.3 DISPATCH、R11(3)、参照 | proved |
| A2 in_progress に入れるのは保持者になる agent だけ。対象は自分の task か未割り当ての task | 参照 (start) | proved |
| A3 worker は別の生きている worker の task を取らない・付け替えない | C (EPIC を最後まで担う)、参照 | proved |
| A4 user の open な task が user から離れるのは orchestrator による場合だけ | 参照 (user の task は release しない) | proved |
| A5 閉じるのは user、保持者、orchestrator だけ。orchestrator は生きている worker の着手済み task を閉じない | 参照 (close) | proved |
| A6 agent が閉じる user-feedback の task には recheck がある (着手済みの作業) | R15、参照 | proved |
| A7 user は閉じるか再開するだけ | 参照 | proved |
| A8 blocker を足すのは保持者か orchestrator だけ | 3.3 のイベント表、参照 | proved |
| A9 defer は agent だけ。user の task は orchestrator が日付つきでだけ | 参照、I8 | proved |
| A10 wrapper 外のイベントは保持者を変えず (open な task を user に渡す場合を除く)、状態は日付による起床でだけ変える | 3.1「書き込みはすべて baton を通る」 | proved |
| A11 needs-reply が付くのは task を user に渡したときだけ | 参照 | proved |
| A12 ask-user は作業 task を閉じる。その task は hooked / in_progress で、尋ねた agent が保持していた | 参照 (ask_user) | proved |
| A13 生きている worker の着手済み task がその worker から離れるのは、本人の release、離脱を確認した保持者、保持者を記憶する日付つき保留の場合だけ | C、参照 | proved |
| E1 closed の task は再開するだけ (open、未割り当て、未着手) | 参照 | proved |
| E2 deferred に入るのは open / hooked / in_progress からだけ | 参照 | proved |
| E3 started は保持者の start でだけ立つ | 参照 | proved |
| E4 新しい agent の保持者は未着手から始める | 参照 | proved |
| E5 in_progress の task を取り戻すと保持者が変わる | 参照 (takeback) | proved |
| E6 新しい worker の保持者には hooked か in_progress で渡る | 参照 | proved |
| E7 in_progress <=> started、hooked => 未着手 | 参照 | proved |
| L_snooze_returns: 日付つき defer は自分で戻る | I8 の理由 | proved (ranking、helpful `wake`) |
| L_unblock_window: blocked の窓は終わる | owner にとっての R6、3.3 | bounded 10 |
| R_* (13 個の証跡: 確認依頼、unblock の窓、user の blocked / snoozed、離脱した保持者からの takeback、各権限が実際に使えること など) | 3.2 | witnessed @1-3 |
| X_A3_worker_scope | 参照ルール (`block` のコメント) | violated @2 (発見 T1) |
| X_A6_feedback_recheck_any | 参照ルール、R15 | violated @2 (発見 T2) |
| X_agent_task_deferred、X_agent_task_dated (証跡) | 3.2「deferred は人が保持する待ちだけ」 | witnessed @2 (欠陥 D3) |

### request.fsl

| 性質 | spec | 結果 |
|---|---|---|
| Q_edges: 3.2 の辺だけ。作成は RECEIVE だけ | 3.2 Request | proved、bounded 16 |
| Q_accepted_final | 3.2 | proved |
| Q_fixed_fields: criteria と due は RECEIVE 後に変わらない (rejected -> planned でも) | 1 章 (request の単位)、3.2 | proved |
| Q_wh_entry_counted、Q_wh_only_on_entry、Q_wh_counted: waiting_human への遷移を毎回数え、それ以外は数えない | R3、3.2 | proved |
| Q_rejection_counted、Q_rejection_only_on_reject、Q_rejected_counted | R1 | proved |
| Q_receive_not_intervention、Q_no_counts_before_receive | R3 | proved |
| Q_created_by_receive | 1 章、3.2 | proved |
| L_received_planned、L_planned_working、L_rejected_replanned | R6 | proved (ranking) |
| R_accepted_first_time (R1/R2 の場合)、R_rejected、R_reject_then_replan、R_waiting_then_working、R_reject_replan_accept、R_counts_saturate | 3.2 | witnessed @5-13 |

### routing.fsl

| 性質 | spec | 結果 |
|---|---|---|
| D_approval_no_jev_llm: 承認は Jev にも LLM にも届かない | 3.5 の表 (承認の行) | proved、bounded 12 |
| D_irreversible_rule_or_gate | 3.5 手順 4 | proved |
| D_check_only_approval | 3.5 | proved |
| D_jev_scope: Jev は可逆で低リスクの種類だけ、有効なときだけ | 3.5 手順 2、R9 | proved |
| D_rule_first: 有効な rule は他のどの手順より先に決める | 3.5 手順 1、R4、R10b | proved |
| D_review_between_decisions、D_review_before_next: RULE_REVIEW は次の判断より先 | 3.5 手順 3、R5 | proved |
| D_decided_by、D_by_is_step、D_by_only_on_decision: 種類ごとに誰が決めてよいか | 3.5 | proved |
| D_rule_decision_has_rule、D_allow_decides | 3.5 手順 1、allow list | proved |
| D_gate_reason: gate に行くのは、一致のない承認、不可逆な判断、closed set 外の LLM の回答だけ | 3.5 手順 4、R4 | proved |
| D_llm_entry: LLM の手順は Jev が見送った後か、Jev が対象外のときだけ | 3.5 | proved |
| D_approval_token: 承認の gate は固定の token でだけ閉じる | 3.5 の gate 回答の行 | proved |
| D_llm_then_review、D_human_then_review | 3.5 手順 3、R5 | proved |
| D_rule_writer: rule store に書くのは RULE_REVIEW だけ | 3.1 decision rule store | proved |
| L_review_done | R5 | proved (ranking) |
| L_routed: 判断は決まるか gate で待つ | R6 | bounded 12 |
| R_by_rule、R_by_allow、R_by_jev、R_by_llm、R_by_human、R_free_text_answer、R_approval_gate_open、R_learned_both、R_jev_off_llm | 3.5 | witnessed @3-8 |

### lifecycle.fsl

| 性質 | spec | 結果 |
|---|---|---|
| P_one_record: lifecycle レコードは高々 1 つ (E1 が置き換える) | 付録 A E1 | proved |
| P_running_no_record | 付録 A S2、return | proved |
| P_record_set_e1、P_record_clear_s2 | 付録 A E1、S2 | proved |
| P_phase_edges: phase は付録 A / 3.2 の辺に沿ってだけ変わる | 付録 A、3.2 Orchestrator | proved |
| P_trig_on_s9、P_trig_off_e7、P_trig_running、P_collector_with_trigger | 付録 A S9、E7、away、O8 | proved |
| P_e3_exit、P_e3_timeout_only_unstopped | 付録 A E3 | proved |
| P_away_skips_e5、P_shutdown_end、P_away_state | 付録 A away mode | proved |
| P_s6_exit (return -> running、day start -> S7)、P_s6_no_record、P_s6_complete | 付録 A S6、return | proved |
| P_handoff_written_e6、P_handoff_consumed_s8、P_handoff_before_s9 | 付録 A E6、S8、K、R12 | proved |
| P_no_midday_rollover、P_rpend_consumed、P_rpend_set | 3.2 Orchestrator、O2、S7 | proved |
| P_stopped_absent、P_mark_stopped: stopped になるのは absent を確認した後で、E3 / S6 の中だけ | 付録 A E3、E4、S6 | proved |
| P_adapter_stop: adapter stop は E3 で、STOP <k> を受けた idle の worker にだけ | 付録 A E3 | proved |
| P_resume_stopped: resume するのは S6 だけ、stopped の session だけ、S2 の後 | 付録 A S6 | proved |
| P_notify: notify は idle の worker にだけ。E2 はレコードのもとで worker ごとに 1 回、tick は actionable のときだけ (生の入力で判定) | 3.1 tick、actionable、notify、E2 | proved |
| P_can_issued: 手順 0 (レコードがあれば作業の CAN action を出さない) と、CAN は存在するときだけ | 3.2 手順 0、1 | proved |
| P_stop_kind、P_stop_kind_away | 3.2 手順 0、E1 | proved |
| P_wait_reason: WAIT は wake source があり、作業の CAN も、レコードも、rollover の理由もないときだけ | 3.2 手順 4、R11(1) | proved |
| P_roll_reason: rollover は理由 1 / 2 のときだけで、作業の CAN やレコードがあるときは出さない。根拠がなければ数えない | 3.2 手順 1-3、R13 | proved |
| P_r14_no_empty_wake: 入力が変わっていない notify 後の worker は、最初に WAIT を受けない | R14 | proved |
| L_stop_reached: worker は STOP <k> に達する (または消える / レコード解放 / off) | 付録 A E2 | bounded 12 (main)、10 (E3 開始、worker 2) |
| L_e3_completes: E3 は timeout なしで終わる | 付録 A E3 | bounded 12 (main)、10 (E3 開始、worker 2) |
| L_day_end: E1 から off か away に達する | 付録 A | bounded 12 (main)、12 (away 開始、worker 1) |
| L_day_start: S1 / S2 から running に達する | 付録 A S1-S10、return | bounded 12 (main: S2 からの return の経路)、14 (off 開始、worker 1: S1 から)、12 (away 開始、worker 1) |
| L_r6_woken: 作業の CAN を持つ idle の worker は tick に起こされる | R6 | bounded 12 (main) と各 variant |
| L_rpend_at_day_start | 3.2 Orchestrator、S7 | bounded 14 (off 開始、worker 1) |
| R_* (14 個の証跡: day end から day start、away と return、timeout の経路、E3 が crash した worker を stopped にする、S6 の REPORT、handoff の消費、allowed での rollover、prohibited での rollover 保留、worker の WAIT / CAN / ROLLOVER) | 付録 A、3.2 | witnessed @1-22 (results/lifecycle-verify-depth32.txt) |
| X_r14_no_repeat_stop | R14、付録 A E2 | violated @5 (欠陥 D1) |
| X_r14_any_wake | R14、3.1 tick | violated (欠陥 D2) |

## liveness

fslc は `leadsTo P ~> Q` を、`fair action` と宣言した action の弱公平性のもとで
検査する。ranking つきの `leadsTo` (`decreases ... helpful a()`) は induction
エンジンが全深さで証明する。ranking のないものは、指定の深さまでの投げ縄形の実行で
検査する。モデルごとの公平性の仮定:

- task: `wake` (bd が日付つきの task を自分で戻す) と `unblock` (blocker が
  なくなれば baton が出す) が fair。他はない。
- request: `plan`、`start_work`、`replan` (baton が出す) が fair。agent の作業
  (`submit`、`wait_human`) と人 (`accept`、`reject`、`resume_work`) は fair でない。
  fair にならない `elsewhere` action が時間の経過を表すので、公平性が実際に効く。
- routing: baton が実行する段の各手順と `rule_review` が fair。場面の到着、人の
  gate への回答、`set_jev`、`set_allow`、`elsewhere` は fair でない。
- lifecycle: tick の notify、worker の `next` / `done`、day start と day end の
  各ステップ、adapter stop (`e3_stop`: adapter stop がいずれ成功すると仮定)、
  (worker, ok) ごとの adapter resume (worker はいずれ resume されるか、3 回の失敗
  の後に REPORT される)、allowed での rollover の完了が fair。fair にしないもの:
  `env` (task store の入力)、`crash`、`orch_dies`、`e3_timeout`、`start`、
  `begin_day_end`、`begin_away`、`begin_return`、`set_flag`、`orch_threshold`。

liveness の性質が失敗しうることの確認: 初版の E3 のルール (STOP <k> の後だけ
stopped にする) では `L_e3_completes` に違反する (worker が STOP <k> の前に crash
し、E3 を出られるのは fair でない timeout だけになる):
`results/lifecycle-live-sanity-oldE3.txt`。

## mutation

| モデル | カタログと抽出したもの | 判定 | killed | kill rate | 生出力 |
|---|---|---|---|---|---|
| `task.fsl` | fslc 組み込みカタログ、全 mutant、BMC 深さ 10。対象は `results/variants/task-mut.fsl` (= `task.fsl` から `X_` の 2 行を除いたもの) | 784 (全数) | 510 | 65.1 % (初版 37.6 %) | `results/task-mutate.txt` |
| `request.fsl` | 組み込み、全数、深さ 14 | 203 (全数) | 190 | 93.6 % | `results/request-mutate.txt` |
| `routing.fsl` | 組み込み、全数、深さ 10 | 265 (全数) | 239 | 90.2 % | `results/routing-mutate.txt` |
| `lifecycle.fsl` | 外部カタログ (下記)。すべての action と guard が読むすべての定義を対象にした 822 個のうち 797 個を判定 | 797 | 618 | 77.5 % | `results/mutation/lifecycle-mutation-summary.txt` |

`fslc mutate` は変異後のモデルの invariant、`trans`、reachable、`leadsTo` を
検査する。deadlock は警告にとどまるので、ステップを無効にする mutant を殺せるのは
reachable か `leadsTo` だけ。

**lifecycle のカタログと抽出。** 組み込みカタログはソース順に mutant を取り、
開始位置を指定できない。worker 2 つの検証は 1 回に数分かかる。そこで
`results/mutation/genmut.py` が外部カタログ (`--from`、mutant ごとに変異後の
spec 全文) を、すべての action と guard が読む定義 (`dec`、`actionable`、
`anyRec`、`stopk`、`allStopped`) に対して生成する。演算子: requires の削除 /
否定、代入の削除、`==`/`!=` の反転、`and`/`or` の交換、`not` の削除、真偽値の
反転、整数 +1、enum の置換 (他の全メンバー。`Phase` だけは宣言順の前後と
`Running`)、fair の削除、init ブロックへの同じ演算子。判定は段階的に行った
(`results/mutation/lcmut.py`)。段階 A は全 mutant を `running` から始まる
worker 1 つの variant (深さ 8) で判定する。段階 B は生き残りを、その action に
深さ 8 以内で届く開始状態を持つ worker 1 つの variant だけに送る (worker が
作業中の E3、E5、off、E4 後の S6、away。対応は `OWNER_VARIANTS`)。段階 A2 は、
マシンの負荷上限を守るため段階 A の 2 つの分割実行を止めたことで未判定に
なった mutant を判定した。各 variant の開始状態は `lifecycle.fsl` で到達可能な
状態で、その深さで到達できない reachable は baseline が通るよう外した。未判定:
生成器が variant に配置できなかった 25 個 (モデルの `forall` ブロック内の init
の 19 行。variant は worker ごとに書くため。`e1` / `s2` の `forall` ブロック内の
6 行)。一覧は summary にある。カバーしていないもの: worker 2 つの variant
(`e2-w2-d6`、`s6b-w2-d6`。`results/mutation/` に用意済み) は時間と負荷の予算内
で実行しなかった。2 つ目の worker でしか現れない mutant (`e2_done`、`s6_done`
の `forall`) は worker 1 つでだけ判定した。所要時間: 4 モデル合計で約 100 分
(負荷上限のあと、lifecycle の各段階は fslc を同時に 2 つまでしか動かさなかった)。

**生き残りの説明** (mutant ごとの一覧は生出力):

- `task.fsl` (274): `results/mutation/explain.py` で分類。生き残りごとに変異後の
  モデルを作り直し、`fslc diff --depth 10` (両方向の refinement) で比べた。等価
  36 (意味の変化なし: `start` の状態検査のような冗長な guard、`wake` / `undefer`
  の到達しない分岐)、ghost のみ 39 (`act` / `gone` / `rc` の書き込み)、init 16
  (変異後の初期状態が到達可能な状態か、情報用のフィールド `confirm_asked`)、
  部分集合 102 (振る舞いを減らすだけ。安全性の性質では殺せない。より強い
  reachable なら殺せる)、上位集合 81 (どの性質も禁じない振る舞いを足す)。
  上位集合はまとまりごとに確認した: ghost しか変えない状態での `drop` /
  `close` (閉じた task を閉じる、着手していない自分の task の `close` は状態の上
  で `drop` と区別できない)、閉じた task の `release` (状態の上で `reopen` と
  区別できない)、閉じた task への `user-feedback` ラベル、release 後に残る
  `started` (誰も保持しない task では情報用のフィールド)。どれも spec の記述に
  反しない。最後の 2 つは参照ルールも制約していない情報用のフィールド。一覧:
  `results/task-mutation-survivors.txt`。
- `request.fsl` (13): 境界のみ 8 (型の範囲)、固定フィールドの初期値 2 と
  `receive` でのその書き込みの削除 2 (値は自由な選択で、重要なのは不変性。
  `Q_fixed_fields` が検査する)、ghost の init 1 (`received`)。
- `routing.fsl` (26): 境界のみ 2。init 18 (変異後の初期状態が到達可能: 進行中の
  判断、学習済みの rule など)。足踏み 2 (Jev の Mid と closed set 外の LLM の回答
  が同じ手順に戻る。部分集合で、公平性のもとでは進む)。`set_jev` の guard の変更 4
  (`jev_on` は rule store が外れたときだけ読むので、他の手順で変えても等価)。
- `lifecycle.fsl` (179): liveness のみ 114 (fair の削除、またはステップの無効化
  / 停滞。lifecycle の mutation の判定には `leadsTo` を入れていない。約 800 個の
  mutant には遅すぎるため。同じステップは深さ上限つきの `leadsTo` 実行が扱う)、
  環境の部分集合 19 (fair にならない環境 action を制限する)、ghost のみ 15
  (`woke` / `chg` のものは、除外した `X_r14` の性質だけが殺す)、init 到達可能 8、
  現在は殺される 7 (`P_last_recorded` と `P_handoff_region`。この生き残りを見て
  実行後に追加)、欠陥 D1 に関係 6 (resume 後に古い最後の action が残る)、等価 5、
  共有定義 2 (`stopk()` を `P_adapter_stop` も読んでいた。この性質は今は生の
  変数を使う)、隠れ 1 (E4 -> off は orchestrator の死の辺でもある)、部分集合 1、
  小さな穴 1 (resume した session の adapter state を述べる性質がない)。
  `results/mutation/` の variant は今回判定したときのスナップショットで、
  `P_last_recorded`、`P_handoff_region`、生の変数を使う `P_adapter_stop` を足す
  前のもの。したがって kill rate は現在のモデルに対する下限。

## 既知の制限と抽象化

- 上限: task は 1 件、request は 1 件 (カウンタは 2 で飽和)、routing は 1 度に
  判断 1 つでキー 2 つ、lifecycle は worker 2 つ。4 モデルすべての invariant と
  `trans` の性質は帰納法で証明した (モデル内で無限深さ)。ranking つき `leadsTo` も
  同様。
- lifecycle の liveness は深さ上限つきで、証明ではない。進行の議論には helpful な
  action が 2 つ以上要るが、チェッカーは 1 つしか受け付けない。主モデルは
  `running` から始まり、深さ 12 以内では away と return を通ってだけ S2 に
  届く。そのため S1 からの day start と `L_rpend_at_day_start` は、`off` から
  始まる worker 1 つの variant でだけ検査した。worker 2 つでの振る舞いは安全性の
  証明だけが扱う。`off` の variant では `L_stop_reached` と `L_e3_completes` は
  空虚 (深さ 14 以内にレコードが立たない)。
- lifecycle の task store は worker ごとの入力 3 つ (`can`、`held`、`ctx`) で、
  いつでも変わる。adapter state は Absent / Idle / Working (`starting`、
  `dialog`、`exited`、`unknown` はない)。worker session の状態は Active /
  Stopped (`resuming`、`rollover_requested`、`retiring`、`retired` はない)。
  worker の rollover は新しい context で同じ枠を再開する動作として表す。RETIRE、
  R12 の間隔と 1 日の上限、throttling、handoff の中身 (flag 1 つ) はモデル化して
  いない。「REPORT してそのステップで止まる」というステップの失敗はモデル化して
  いない。shutdown の途中で orchestrator の session が終わる場合はモデル化した
  (`orch_dies`)。
- S6 の読み方 (付録 A では未確定): S6 が `ok` で resume し、同じ S6 の中で再び
  死んだ worker は stopped にするが、その S6 では再 resume しない (`done6`)。
  もう一方の読み (再 resume する) では crash のループで S6 が終わらず、
  `L_day_start` が失敗する。
- routing: 「必ず RULE_REVIEW が続く」は「RULE_REVIEW がその role の次の action」
  (新しい判断を先に始めない) としてモデル化した。Jev と LLM の精度、しきい値、
  「Jev には短い事実だけ」はモデルの外。
- task の権限の性質 (A1-A13) は、参照 wrapper のルールをそのコメントどおりに
  述べたもの。spec は actor のルールを列挙していない。
- ghost 変数 (task の `act`、`gone`、`rc`、routing の `by`、`tok`、request の
  `received`、lifecycle の `astop`、`woke`、`chg`、`to4`、`de_done`、`ret_done`)
  はどの guard も読まない。`AUX_*` の invariant は帰納法の補助で、spec の性質では
  ない。

## 見つかった欠陥

spec の本文は変更していない。各項目には `results/` の反例または証跡と修正案がある。

spec の欠陥:

- **D1. E2 が、worker がすでに受け取った STOP を再送する (付録 A E2、R14)。**
  E2 は「いま idle の各 worker」に notify する。E1 の時点で working だった worker
  は E2 の間に action を終え、`next` で `STOP <k>` を受けて idle になる。そこへ
  E2 が notify すると、次の `next` は同じ `STOP <k>` を返し、R14 が数える LLM の
  起床になる。反例 (5 ステップ): day end 開始、tick が worker 1 に notify、E1、
  worker 1 の `next` -> STOP day_end、E2 が worker 1 に notify
  (`results/lifecycle-X_r14_no_repeat_stop.txt`)。修正案: E2 は、最後の action
  が現在のレコードのもとで出た `STOP <k>` ではない idle の worker にだけ notify
  する (L1 でレコードの実体を識別し、同じ種類の以前のレコードの STOP も数えない)。
- **D2. `tick` と `next` の間に入力が変わると R14 = 0 を保証できない (1 章 R14、
  3.1 tick)。** tick は `decide()` が actionable な worker に notify するが、起こ
  された worker が `next` を実行する前に別の書き込み (別の worker が task を取る、
  wake source が変わる) で `decide()` が WAIT になりうる。反例:
  `results/lifecycle-X_r14_any_wake.txt`。入力が変わらなければ性質は成り立つ
  (`P_r14_no_empty_wake`、proved)。修正案: notify 時と最初の `next` 時の L1 の
  入力スナップショットが等しい起床だけを R14 で数える。または R14 を率で定め、
  競合は別に数える。
- **D3. 「`deferred` は人が保持する待ちだけ」が I1-I10 と矛盾する (3.2 Task)。**
  移植したルールは、usage 待ちの agent の task を defer し、agent 自身の task を
  日付つきで保留する (`wake_to`、I10)。そうでなければ I10 は意味を持たない。
  証跡: `X_agent_task_deferred`、`X_agent_task_dated` (2 ステップ、
  `results/task-verify-depth10.txt`)。修正案: 「deferred: 日付または usage を
  待つ。user が保持する task は日付つきでだけ defer する (I8)」とする。または
  agent の defer と I10 をまとめて外す。
- **D4. trigger が無効な間は「次の tick がそこから再試行する」が起きない (付録 A
  冒頭)。** 失敗したステップは止まって次の `tick` を待つが、trigger は E7 から
  S9 まで無効なので、E8 や day end 後の day start の S1-S8 での失敗は再試行され
  ない。本文を読んで見つけたもので、ステップの失敗はモデル化していない。修正案:
  E7 より後と S9 より前のステップは、`tick` ではなく orchestrator の次の
  `baton next` (または人) が再試行する。

曖昧さ (一方の読みでモデル化し、「既知の制限」に記載):

- **D5. S6 と、resume 直後に再び死んだ session。** 「ok -> 次の worker」と
  「absent -> stopped にして resume」。モデルは同じ S6 の中では再 resume しない。
  もう一方の読みでは resume と crash の無限ループを許す。修正案: 失敗だけでなく
  resume の試行すべてを 3 回に数える。
- **D6. 「必ず RULE_REVIEW が続く」(3.5 手順 3)。** 「その role の次の action」と
  してモデル化した。別の判断が先に来てよいなら、rule ができる前に同じ場面が再び
  LLM に届く。修正案: 「その role の次の action である」と書く。

移植した参照ルールでの発見 (spec ではない。モデルは参照の振る舞いを保ち、反例を
記録する):

- **T1. worker が別の生きている worker の task を defer / undefer できる。**
  `defer(until=false)` と `undefer` は actor が agent であることしか確かめず、
  参照自身の「worker は別の worker の task を止めない」に反する。反例 (2 ステップ):
  AgentA が start し、AgentB が defer する (`results/task-X_A3_worker_scope.txt`)。
  修正案: どちらも actor が保持者 (または記憶された保持者) か orchestrator である
  ことを求める。
- **T2. `drop` が user-feedback の task を recheck なしで閉じる。** `close` と
  `ask_user` は agent が user-feedback の task を閉じるとき recheck を求めるが、
  `drop` (未着手) は求めないため、user のフィードバックが記録なしに閉じられうる
  (R15)。反例 (2 ステップ): user feedback を付け、orchestrator が drop する
  (`results/task-X_A6_feedback_recheck_any.txt`)。修正案: `drop` は user-feedback
  の task を拒否するか、同じく recheck を求める。

初版の欠陥で、現在の spec が直し、モデルが検査するようになったもの: work CAN と
actionable (`P_can_issued`、`P_notify`、`P_roll_reason`)、E1 による既存レコード
の置換 (`P_one_record`)、E3 が absent の worker を stopped にする
(`L_e3_completes`、`R_e3_absent_marked`。旧ルールは liveness に違反する。
「liveness」を参照)、decide() の手順 0 (`P_can_issued`、`P_stop_kind`)。
