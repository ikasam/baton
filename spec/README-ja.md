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
| `lifecycle.fsl` | orchestrator の day start / day end / away / return / pause / resume と worker session 2 つ。lifecycle レコード、worker の `decide()` (手順 0 と rollover の述語)、tick / notify、adapter の stop / resume、orchestrator の rollover flag、handoff、L7 collector | 1 章 (R6、R11(1)、R13、R14)、3.1、3.2、付録 A |
| `request.fsl` | request のライフサイクル (状態のみ) | 1 章 (R1-R3)、3.2 Request |
| `routing.fsl` | 判断の段 (decision ladder): rule store、allow list / 計算済みの前提条件、Jev、LLM の判断、人の gate、RULE_REVIEW | 1 章 (R4、R5、R10b)、3.1 decision rule store、3.5 |
| `results/*.txt` | コマンドの生出力。1 行目がリポジトリのルートで実行した正確なコマンド | |
| `results/variants/` | 個別の実行に使う派生モデル (別の開始状態からの liveness、task の mutation 用コピー) | |
| `results/mutation/` | lifecycle の mutation: variant、mutant の生成器と実行スクリプト、集計結果 | |

## 実行方法 (リポジトリのルートから)

失敗が想定される性質はもうない (最初のレビューの `X_` の性質は、spec の修正後に
通る性質になった。「欠陥」を参照)。

```
fslc check spec/task.fsl
fslc verify spec/task.fsl --depth 10 --vacuity error
fslc verify spec/task.fsl --engine induction --depth 10 --vacuity error

fslc check spec/request.fsl
fslc verify spec/request.fsl --depth 16 --vacuity error
fslc verify spec/request.fsl --engine induction --depth 16 --vacuity error

fslc check spec/routing.fsl
fslc verify spec/routing.fsl --depth 12 --vacuity error
fslc verify spec/routing.fsl --engine induction --depth 12 --vacuity error

fslc check spec/lifecycle.fsl
# 安全性、無限深さ (すべての invariant と trans)。正確な --exclude-property の
# 一覧 (すべての leadsTo と reachable) は
# results/lifecycle-verify-induction.txt の 1 行目
fslc verify spec/lifecycle.fsl --engine induction --depth 3 --exclude-property ...
# 到達可能性の証跡と深さ 32 までの安全性 (数分)
fslc verify spec/lifecycle.fsl --depth 32 --exclude-property ...   # results/lifecycle-verify-depth32.txt
# liveness (深さ上限つき。「liveness」を参照)
fslc verify spec/lifecycle.fsl --depth 12 --exclude-property ...   # results/lifecycle-live-running-d12.txt
fslc verify spec/results/variants/lc-e3w-w2-live.fsl --depth 10 ...
fslc verify spec/results/variants/lc-off-w1-live.fsl --depth 14 ...
fslc verify spec/results/variants/lc-away-w1-live.fsl --depth 12 ...

fslc mutate spec/task.fsl --depth 10 --max-mutants 5000
fslc mutate spec/request.fsl --depth 14 --max-mutants 5000
fslc mutate spec/routing.fsl --depth 10 --max-mutants 5000
```

lifecycle の mutation は独自のカタログを使う (「mutation」を参照)。
`results/mutation/` のスクリプトで再生成し判定する。

lifecycle の実行は `--vacuity warn` (既定) を使う。worker が 2 つだとチェッカーの
vacuity probe が状態数の上限に達し、判定ではなく `vacuity_probe_truncated` を返す
ため。lifecycle の性質が空虚でないことは、代わりに到達可能性の証跡で示す。他の 3
モデルは `--vacuity error` で実行する。

## 性質、spec の節、結果

結果の凡例: **proved** = 帰納法による無限深さの証明 (invariant / trans、または
ranking つき leadsTo)。**bounded N** = 深さ N まで違反なし (BMC。leadsTo は
投げ縄形の実行)。**witnessed @N** = N ステップで到達可能。生の出力は
`results/<model>-*.txt`。

### task.fsl

| 性質 | spec / 根拠 | 結果 |
|---|---|---|
| I1-I4、I6-I10 (I5 は未使用) | 3.2 Task (参照の invariant) | proved、bounded 10 |
| AUX_wake_to_agent (補助) | なし | proved |
| A1 dispatch (新しい保持者に hooked で渡す) は orchestrator だけ | 3.3 DISPATCH、R11(3)、参照 | proved |
| A2 in_progress に入れるのは保持者になる agent だけ。対象は自分の task か未割り当ての task | 参照 (start) | proved |
| A3 worker は別の生きている worker の task を取らない・付け替えない | C (EPIC を最後まで担う)、参照 | proved |
| A3c worker が deferred / 保留中の task を戻せるのは、自分が保持するか記憶された保持者である場合だけ | 3.2 Task (T1) | proved |
| A4 user の open な task が user から離れるのは orchestrator による場合だけ | 参照 (user の task は release しない) | proved |
| A5 閉じるのは user、保持者、orchestrator だけ。orchestrator は生きている worker の着手済み task を閉じない | 参照 (close) | proved |
| A3b worker は別の生きている worker の task の状態を変えない (defer / undefer は自分の task だけ)。機械的な unblock を除く | 3.2 Task (T1) | proved |
| A6 user-feedback の task を閉じる・drop するときは recheck を記録する (user 本人が閉じる場合は除く) | 3.2 Task (T2)、R15 | proved |
| A7 user は閉じるか再開するだけ | 参照 | proved |
| A8 blocker を足すのは保持者か orchestrator だけ | 3.3 のイベント表、参照 | proved |
| A9 defer は agent だけ。user の task は orchestrator だけ | 参照、I8 | proved |
| A10 wrapper 外のイベントは保持者を変えず (open な task を user に渡す場合を除く)、状態は日付による起床でだけ変える | 3.1「書き込みはすべて baton を通る」 | proved |
| A11 needs-reply が付くのは task を user に渡したときだけ | 参照 | proved |
| ghost `op` に対する操作の契約 (参照 wrapper の各操作の前提と効果): C_op_recorded (各ステップは操作を記録する)、C_handoff、C_give_user、C_start、C_ask_user、C_block、C_blockers_close、C_unblock、C_takeback、C_defer、C_close、C_drop、C_mark_feedback、C_release (blocked の task は、離脱を確認した保持者のものを orchestrator が外すときだけ)、C_wake、C_undefer、C_reopen。wrapper 外のイベントは `act == NoOne` を記録する | 参照 wrapper、3.2 Task | proved |
| A12 ask-user は作業 task を閉じる。その task は hooked / in_progress で、尋ねた agent が保持していた | 参照 (ask_user) | proved |
| A13 生きている worker の着手済み task がその worker から離れるのは、本人の release、離脱を確認した保持者、保持者を記憶する日付つき保留の場合だけ | C、参照 | proved |
| E1 closed の task は再開するだけ (open、未割り当て、未着手) | 参照 | proved |
| E2 deferred に入るのは open / hooked / in_progress からだけ | 参照 | proved |
| E3 started は保持者の start でだけ立つ | 参照 | proved |
| E4 新しい agent の保持者は未着手から始める | 参照 | proved |
| E5 in_progress の task を取り戻すと保持者が変わる | 参照 (takeback) | proved |
| E6 新しい worker の保持者には hooked か in_progress で渡る | 参照 | proved |
| E7 in_progress <=> started、hooked => 未着手 | 参照 | proved |
| E8 deferred の task はすべて日付つきで、別の task を待たない | 3.2 Task (D3) | proved |
| U1 undefer は task を戻す (閉じたり再び保留したりしない)。保留中の task は記憶された保持者に hooked で戻る | 3.2 Task、参照の undefer | proved |
| L_snooze_returns: 日付つき defer は自分で戻る | I8 の理由 | proved (ranking、helpful `wake`) |
| L_unblock_window: blocked の窓は終わる | owner にとっての R6、3.3 | bounded 10 |
| R_* (15 個の証跡: 確認依頼、unblock の窓、user の blocked / snoozed、離脱した保持者からの takeback、agent の task の日付つき保留、各権限が実際に使えること など)。権限が使えることを示す証跡はどれも ghost `op` で実行した action を名指しする (例: `R_worker_undefers` は `op == OUndefer` を要する)。同じ状態への別の経路では代わりにならない | 3.2 | witnessed @1-3 |

### request.fsl

| 性質 | spec | 結果 |
|---|---|---|
| Q_edges: 3.2 の辺だけ。作成は RECEIVE だけ | 3.2 Request | proved、bounded 16 |
| Q_accepted_leaves_only_rejected: accepted から出られるのは受け入れの取り下げ (`withdraw_accept`、bt-rcq.52) だけで、そのとき rejected になる。`Q_accepted_final` の置き換え | 3.2 | proved |
| Q_fixed_fields: criteria と due は RECEIVE 後に変わらない (rejected -> planned でも) | 1 章 (request の単位)、3.2 | proved |
| Q_wh_entry_counted、Q_wh_only_on_entry、Q_wh_counted: waiting_human への遷移を毎回数え、それ以外は数えない | R3、3.2 | proved |
| Q_rejection_counted、Q_rejection_only_on_reject (却下は `reject` と `withdraw_accept` で数える)、Q_rejected_counted | R1 | proved |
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
| D_op_rule_hit、D_op_rule_miss、D_op_check、D_op_jev (Mid -> LLM、Yes / No は決める)、D_op_llm (closed set 内の回答は決め RULE_REVIEW が続く。set 外の回答は gate へ行き、LLM には戻らない)、D_op_gate、D_op_review (結果が「rule」のときだけ rule を保存する)、D_op_scene、D_op_set_jev、D_op_set_allow、D_op_input、D_op_else、D_op_recorded、D_inputs_by_env: 各手順の結果を、実行した操作 `rop` とその入力に対して述べる | 3.5 | proved |
| R_llm_escalates、R_jev_passes_on、R_review_no_rule | 3.5 | witnessed @3-5 |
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
| P_away_skips_e5 (E5、E6、E8 は業務終了だけ。E7 は中断も通る)、P_shutdown_end (away は away で、中断は E7 で、業務終了は E5 で終わる)、P_away_state | 付録 A away mode、pause mode | proved |
| P_paused_state: Paused は away の記録、mode pause、trigger と collector が止まっている。AUX_pause_no_ho: 中断は handoff を書かない | 付録 A pause mode | proved |
| P_s6_exit (return -> running、中断後の resume -> S9、day start -> S7)、P_s6_no_record、P_s6_complete (S6 が stopped のまま残す worker は 3 回失敗して REPORT されたもの)、P_s6_reconciled (active な session が absent のあいだは S6 を終えない) | 付録 A S6、return | proved |
| P_s6_reported_after_three: S6 が stopped の worker をあきらめるのは失敗 3 回のときだけ。P_s6_fresh: S2 が失敗回数と REPORT をリセットする | 付録 A S2、S6 | proved |
| P_handoff_written_e6、P_handoff_consumed_s8、P_handoff_before_s9 | 付録 A E6、S8、K、R12 | proved |
| P_no_midday_rollover、P_rpend_consumed、P_rpend_set、P_s7_consumes_rpend (S7 と allowed での rollover が保留中の rollover を消す) | 3.2 Orchestrator、O2、S7 | proved |
| P_stopped_absent、P_mark_stopped: stopped になるのは absent を確認した後で、E3 / S6 の中だけ | 付録 A E3、E4、S6 | proved |
| P_adapter_stop: adapter stop は E3 で、STOP <k> を受けた idle の worker にだけ | 付録 A E3 | proved |
| P_resume_stopped: resume するのは S6 だけ、stopped の session だけ、S2 の後。P_resume_idle: resume した session は idle で next の直前 | 付録 A S6、3.1 resume | proved |
| P_absent_keeps_last: session が absent になる (crash、adapter stop) とき action は出ない | 付録 A E3 | proved |
| ghost `lop` / `low` (各ステップが実行した操作とその worker。L1 の記録に相当) に対する操作の契約: P_op_tick_notify、P_op_e2_notify (notify は active で idle の session にだけ。tick は actionable でレコードがないときだけ。E2 は 1 回だけで、このレコードの STOP <k> の後は出さない)、P_op_adapter_stop、P_op_resume、P_op_mark、P_op_issue、P_op_issue_kind、P_op_done、P_op_env_crash、P_op_begin、P_op_e1 (E1 は新しいレコードインスタンスを始める。どの worker も通知済み・STOP <k> 済みとは数えない)、P_op_roll_fresh (worker の rollover の後継は新しい context で始まる)、P_op_e6 (E6 は未完了項目 `items` を handoff に書く)、P_answers_by_env (resume の応答 `rok` と `items` は `env_answers` でだけ変わる)、P_op_env_answers (`env_answers` は task store の入力を変えない)、P_op_recorded (各ステップは操作を記録する)、P_step_table (day start / day end の各ステップは自分の phase から付録 A が示す phase に移る。phase 内の操作は phase を変えない) | 付録 A、3.1 notify / stop / resume、3.2 | proved |
| P_notify: notify は idle の worker にだけ。E2 はレコードのもとで worker ごとに 1 回、tick は actionable のときだけ (生の入力で判定) | 3.1 tick、actionable、notify、E2 | proved |
| P_can_issued: 手順 0 (レコードがあれば作業の CAN action を出さない)、CAN は存在するときだけ、かつ active で作業中かつ next の直前の session にだけ | 3.2 手順 0、1 | proved |
| P_issue_ready、P_issued_ends_turn、P_turn_end: action を出すのは、ターン中で next の直前の active な session にだけ。WAIT / STOP / ROLLOVER はターンを終え、作業の CAN は作業を始め、ターンを終えるのは next だけ | 3.2、3.3 | proved |
| P_stop_kind、P_stop_kind_away | 3.2 手順 0、E1 | proved |
| P_wait_reason: WAIT は wake source があり、作業の CAN も、レコードも、rollover の理由もないときだけ | 3.2 手順 4、R11(1) | proved |
| P_roll_reason: rollover は理由 1 / 2 のときだけで、作業の CAN やレコードがあるときは出さない。根拠がなければ数えない | 3.2 手順 1-3、R13 | proved |
| P_r14_no_empty_wake: 入力が変わっていない notify 後の worker は、最初に WAIT を受けない (R14 が数えるのはこの場合だけ) | R14 (D2) | proved |
| P_r14_no_repeat_stop: 現在のレコードの実体のもとですでに STOP <k> を受けた worker は、どの notify でも起こさない | R14、付録 A E2 (D1) | proved |
| P_stop_instance: レコード実体のフラグは、最後の action が有効なレコードの種類の STOP であることを表す | 付録 A E2 | proved |
| P_s6_absent_again_counts: ok で resume した後に再び absent になった session は失敗 1 回に数え、3 回目の失敗までは再び resume できる | 付録 A S6 (D5) | proved |
| L_stop_reached: worker は STOP <k> に達する (または消える / レコード解放 / off) | 付録 A E2 | bounded 12 (main)、10 (E3 開始、worker 2) |
| L_e3_completes: E3 は timeout なしで終わる | 付録 A E3 | bounded 12 (main)、10 (E3 開始、worker 2) |
| L_day_end: E1 から off、away、paused のどれかに達する | 付録 A | bounded 12 (main)、12 (away 開始、worker 1。中断を足したあとに再実行) |
| L_day_start: S1 / S2 から running に達する | 付録 A S1-S10、return | bounded 12 (main: S2 からの return の経路)、14 (off 開始、worker 1: S1 から)、12 (away 開始、worker 1) |
| L_r6_woken: 作業の CAN を持つ idle の worker は tick に起こされる | R6 | bounded 12 (main) と各 variant |
| L_rpend_at_day_start | 3.2 Orchestrator、S7 | bounded 14 (off 開始、worker 1) |
| R_* (18 個の証跡: 中断の `R_paused_state`、`R_pause_resume_running`、`R_pause_day_start` (別の日の再開は Paused からの day start。@9、@16、@12 で到達)、day end から day start、away と return、timeout の経路、すでに STOP <k> を持つ worker を E2 が飛ばす、E3 が crash した worker を stopped にする、S6 の REPORT、handoff の消費、allowed での rollover、prohibited での rollover 保留、worker の WAIT / CAN / ROLLOVER) | 付録 A、3.2 | witnessed @1-22 (results/lifecycle-verify-depth32.txt) |

## liveness

fslc は `leadsTo P ~> Q` を、`fair action` と宣言した action の弱公平性のもとで
検査する。ranking つきの `leadsTo` (`decreases ... helpful a()`) は induction
エンジンが全深さで証明する。ranking のないものは、指定の深さまでの投げ縄形の実行で
検査する。モデルごとの公平性の仮定:

- task: `wake` (bd が日付つきの task を自分で戻す) と `unblock` (blocker が
  なくなれば baton が出す) が fair。他はない。
- request: `plan`、`start_work`、`replan` (baton が出す) が fair。agent の作業
  (`submit`、`wait_human`) と人 (`accept`、`reject`、`withdraw_accept`、`resume_work`) は fair でない。
  fair にならない `elsewhere` action が時間の経過を表すので、公平性が実際に効く。
- routing: baton が実行する段の各手順と `rule_review` が fair。ただしスケジュール
  だけ (action に引数はない)。その入力 (Jev の score `jscore`、LLM の回答 `lans`、
  review の結果 `rvw`) は fair にならない `judge_input` が決める状態なので、どの
  結果もいずれ来るとは仮定しない。場面の到着、人の gate への回答、`set_jev`、
  `set_allow`、`elsewhere` は fair でない。
- lifecycle: tick の notify、worker の `next` / `done`、day start と day end の
  各ステップ、adapter stop (`e3_stop`: adapter stop がいずれ成功すると仮定)、
  worker ごとの adapter resume (スケジュールだけ。成功するかは fair にならない
  `env_answers` が決める状態 `rok[w]`。adapter の答えが何であれ、worker は resume
  されるか 3 回の失敗の後に REPORT される)、E6 (未完了の項目があるかは同じく
  `env_answers` が決める状態 `items`)、allowed での rollover の完了が fair。fair にしないもの:
  `env` (task store の入力)、`crash`、`orch_dies`、`e3_timeout`、`start`、
  `begin_day_end`、`begin_away`、`begin_pause`、`begin_return`、`begin_resume`、`set_flag`、`orch_threshold`。

liveness の性質が失敗しうることの確認: 初版の E3 のルール (STOP <k> の後だけ
stopped にする) では `L_e3_completes` に違反する (worker が STOP <k> の前に crash
し、E3 を出られるのは fair でない timeout だけになる):
`results/lifecycle-live-sanity-oldE3.txt`。

## mutation

| モデル | カタログと抽出したもの | 判定 | killed | kill rate | 生出力 |
|---|---|---|---|---|---|
| `task.fsl` | fslc 組み込みカタログ、全 mutant、BMC 深さ 10。操作の契約 C_* を完成させた後 (すべての操作の前提と効果) | 1062 (全数) | 844 | 79.5 % (最初の契約では 71.8 %、契約の前は 57.3 %、初版 37.6 %) | `results/task-mutate.txt` |
| `request.fsl` | 組み込み、全数、深さ 14 | 222 (全数) | 208 | 93.7 % | `results/request-mutate.txt` |
| `routing.fsl` | 組み込み、全数、深さ 10 (結果の契約の後) | 442 (全数) | 404 | 91.4 % | `results/routing-mutate.txt` |
| `lifecycle.fsl` | 外部カタログ (下記)。すべての action と guard が読むすべての定義を対象にした 1021 個 (`env_answers` の前は 1013 個、操作の ghost の前は 840 個) のうち 1000 個を判定 | 1000 | 899 | 89.9 % | `results/mutation/lifecycle-mutation-summary.txt` |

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
状態で、その深さで到達できない reachable は baseline が通るよう外した。未判定: init の
20 個 (モデルの `forall` の init ブロック内の行。variant は worker ごとに書く
ため)。一覧は summary にある。カバーしていないもの: worker 2 つの variant
(`e2-w2-d6`、`s6b-w2-d6`。`results/mutation/` に用意済み) は時間と負荷の予算内
で実行しなかった。2 つ目の worker でしか現れない mutant (`e2_done`、`s6_done`
の `forall`) は worker 1 つでだけ判定した。所要時間: 4 モデル合計で約 100 分
(負荷上限のあと、lifecycle の各段階は fslc を同時に 2 つまでしか動かさなかった)。

**回と最終表の作り方。** 初回 (上記) はカタログ `results/mutation/catalog.json` を
判定した。spec の修正後は、変更した 6 つの action (D1 のレコード実体フラグ `sr`
のための `next_stop`、`e1`、`e2_notify`、`e2_done`、`s2` と、D5 のための
`s6_reconcile`) の 169 個だけを再判定した (`catalog-rerun.json`、variant は
`rerun/`)。その後のレビューで、`genmut.py` が変異をファイル全体の同一行の中での
出現順位で配置していたことがわかった。variant の init ブロックが別の値
(`phase = Running` ではなく `phase = S6`) を持つと順位がずれ、変異が別の action に
入る (`s10` の `phase = Running` の削除が `orch_rollover_done` に適用された)。
生成器は今、各変異をその持ち主の action、定義、init ブロックの中で、持ち主の同一行の
中での同じ順位に置き、持ち主がその行をモデルと同じ回数持たない mutant は配置しない
(未配置として一覧にする)。`results/mutation/audit_placement.py` は、以前の 2 回の
実行の variant ファイルそのものに古い照合を再生した。13 件の判定が持ち主の外に適用
されていた (初回 5 件。すべて S6 variant で、`s7` の `rpend` の行と `s10` の
`phase = Running`。再実行 8 件。`e1` の `sr[w] = false` が `s2` に、`e2_done` の
`phase = E3` が E3 variant の init に入った)。`misplaced-first-run.json` /
`misplaced-rerun.json` に一覧があり、破棄した。第 3 回 (`round3/`: 現在のモデルから
作り直したカタログ、作り直した worker 1 つの variant 6 つ) は、直した照合で 43 個を
再判定した: 持ち主の外に置かれた 13 個、`s6_reconcile` の全 24 個 (性質が変わった
ため)、古い照合では配置できなかった mutant (`e1` / `s2` の `forall` ブロック内)。
結果: 5 件の判定が survived から killed に変わった (`s10` の `phase = Running` の
3 個と、強めた `P_s6_absent_again_counts` が殺す `s6_reconcile` の `done6` の削除と
`and`/`or` の交換)。killed から survived はなし、変わらず 30、初めて判定 8 (うち
killed 3)。最終表 (`round3/merged-final.json`、`results/mutation/combine.py` が作る)
は、現在のカタログの各 mutant について最新の有効な判定を取る: 第 3 回、なければ
再実行、なければ初回 (カタログをまたいだ mutant の対応は、持ち主、演算子、元の行、
新しい行で取る)。

**第 4 回と第 5 回: 生き残りの分類の監査。** さらなるレビューで、liveness のみと
分類した生き残りが禁じられた振る舞いを足しうることがわかった (m693 / m695 は失敗 1、
2 回で `done6` を立て、S6 が早く終わる。m170 / m179 は idle や absent の worker に
作業の CAN を出す)。liveness のみ (110)、深さ (8)、環境の部分集合 (19)、隠れ (1)、
部分集合 (1) の生き残りをすべて監査し直し、振る舞いを足す場合が示した不足の安全性の
性質を足した: `P_can_issued` は準備のできた session を求める。`P_issue_ready`、
`P_issued_ends_turn`、`P_turn_end` は出すすべての action を扱う。`P_s6_complete` /
`P_s6_reported_after_three` は S6 が worker をあきらめる前に失敗 3 回を求め、
`P_s6_fresh` は S2 が回数をリセットすることを求める。`P_resume_idle`、
`P_absent_keeps_last`、`P_s7_consumes_rpend`。第 4 回は生き残り 177 個すべてを
作り直した worker 1 つの variant 6 つで再判定した (variant の実行 427 回): 53 個が
killed。続いて off と S6 の variant に、古い S6 のカウンタ (前の day start で REPORT
された `tries = 3` の worker) と作業中に crash した worker を持つ開始状態を与え、
第 5 回はそれらの variant が届く生き残り 42 個を再判定した: さらに 3 個 killed (S2 が
`tries` / `done6` をリセットしない、resume が `turn` をリセットしない)。177 個の
うち 56 個が死に、残り 121 個はそれぞれ根拠つきで分類し直した
(`results/mutation/lcclass2.py`)。以前の liveness のみ 110 個のうち、36 個が死に、
31 個は liveness のみのまま (すべて `fair` の削除だけ)、27 個が部分集合、3 個が環境の
部分集合、3 個が等価、2 個が包含になった。最終表は第 5 回から 42 件、第 4 回から 135
件、第 3 回から 36 件、再実行から 105 件、初回から 502 件を取る
(`round5/merged-final.json`。第 4、5 回の variant は `round5/`)。

**第 6 回と第 7 回: 操作を明示的な出来事として扱う。** レビューで、状態の変化に
対して書いた性質は、その変化を起こさない操作を見逃すことがわかった: m394 は E2 に
作業中の session へ notify させた (Idle -> Working の変化がないので `P_notify` が
効かない)。summary はそれを `done` に包含されるとしていた。今は各 action が、実行
した操作とその worker を ghost `lop` / `low` に記録し (L1 と同じ)、各操作の前提と
効果をその ghost に対して述べる (上の操作の契約の行)。day start / day end の
ステップ表も含む。ghost `astop` は外した (`lop == OE3Stop` に置き換え)。カタログを
作り直した (`round6/catalog4.json`、1013 個。42 値の `lop` の enum は `Phase` と
同様に、前後と `ONone` に抽出)。第 6 回は fair 以外の生き残り 110 個と、新しいか
未判定の 175 個を、各 action に届く variant と、より安い深さ 6 の running の
variant (`run-w1-d6`。E2 の notify に届くように) で再判定した: 133 個 killed。
`P_op_recorded` とステップ表の phase 内の規則を足した後、第 7 回は生き残った `lop` の
mutant 49 個を再判定した: 49 個すべて killed。最終表 (`round7/merged-final.json`)
は第 7 回から 49 件、第 6 回から 205 件、第 5 回から 21 件、第 4 回から 74 件、第 3 回
から 36 件、再実行から 105 件、初回から 501 件を取る。前回根拠つきで分類した生き残り
121 個のうち、20 個が今は死ぬ (包含 4 個すべて、等価としていた `done` の 4 個、部分
集合 11 個、環境の部分集合 1 個)。3 個は `astop` とともに消えた。

**第 8 回: 環境の応答と生き残りの見直し。** resume の結果 `rok[w]` と handoff の
項目 `items` を、fair にならない `env_answers` が決める環境の状態にした (カタログ
`round8/catalog5.json` は 1021 個。`s6_resume`、`e6`、`env`、`env_answers`、init
ブロックで新しいか変わったシグネチャが 32 個)。判定の前に、第 7 回の生き残りを 2 つの
問いで見直した: (a) 根拠が誤った結果を公平性や liveness で言い逃れていないか、
(b) mutant が spec の禁じる操作をするか、禁じるステップに届くか。3 つの穴が見つかり、
安全性の性質で塞いだ: E1 が `nt` をリセットしない (古い通知フラグで E2 が worker を
飛ばす。以前は「notify が減るだけで timeout が補う」としていた) -> `P_op_e1`。
worker の rollover が context の証拠を持ち越す、または作る (以前は「ctx は自由な
選択」としていた) -> `P_op_roll_fresh`。`env` が task store の入力を変えながら
`OEnvAnswers` と記録する -> `P_op_env_answers`。第 8 回 (`round8/plan8.py`、variant は
`round8/`) は、変更した 4 つの action の全 mutant、新しい init の mutant 2 個、`fair` の
削除でも ghost の書き込みでもない第 7 回の生き残りすべて (123 個。それぞれ段階 P の
主な variant 1 つ、`s6_resume`、`env`、`env_answers` は 2 つ) を再判定した: 74 個
killed。`P_op_env_answers` は段階 P の実行の後に足した: それで判定したのは m107 と
m433 (作り直した run と away の variant) だけで、`round8/` の e5 / off / S6 の variant の
写しはそれより前のもの。第 8 回では生き残ったが以前の回が深さ 8 の running の variant で
殺していた 2 個 (m448、m631) は、現在のモデルから作り直したその variant で再判定した:
m631 (`running` に移した `e6`) は死に、m448 は残る (部分集合)。`combine.py merge8` は
各 mutant の最新の判定を取る。第 7 回の生き残りのうち、
`e6` の handoff の書き込みの削除は `P_op_e6` で、rollover の `ctx` の mutant は
`P_op_roll_fresh` で、`e1` の `nt` の削除は `P_op_e1` で、`env` の `OEnvAnswers` の記録は
`P_op_env_answers` で死ぬ。

**第 9 回: すべての生き残りの分類を、届くすべての variant で。** レビューで、判定した
variant が少なすぎたため分類が誤っていた生き残りが 2 つ見つかった: m883 (`s6_done` が
`ad != Absent` ではなく `ad != Working` を待つ) は active な session が absent のまま
S6 を終え、その reconcile を飛ばした。m716 (`s1` を S2 に移す) は、S2 に
`begin_return` で入る return の経路で動き、`P_step_table` を破る。性質
`P_s6_reconciled` (active な session が absent のあいだは S6 を終えない) を足した。
第 9 回 (`round9/plan9.py`、variant は `round9/`、現在のモデルから作り直したもの) は、
部分集合、環境の部分集合、等価に分類した生き残りすべてと m716、m883 (41 個) を、
baseline が変異した action に届く (定義なら、それを読む action に届く) worker 1 つの
すべての variant で再判定した。away / return の経路も含む: 深さ 8 の running、E3、E5、
off、S6、away の variant で 155 回 (深さ 6 の running は飛ばした: 深さ 8 のものと同じ
状態から始まり、届く範囲が狭い)。8 個が死んだ: m883 (`P_s6_reconciled`)、m716
(`P_step_table`、away の variant)、m75 (tick が作業の CAN にだけ反応する。
`R_worker_rollover`)、m408 (`begin_away` が古い `ret` を残す。`AUX_ret`。帰納法の補助で、
S6 の外で `ret` を読む guard はない)、`e5`、`e6`、`e7`、`start` の phase の guard を
動かした 4 個 (停滞で、E3 の variant の reachable で殺される。部分集合という読みは
正しかったが、今は killed に数える)。残り 33 個は分類が変わらず、各主張を届くすべての
variant での判定と照らし直した。根拠を 2 つ直した: `s1` は「そのステップ自身を通って
だけ届く」の規則から外した。`e2_notify` の `not` の削除は「notify が減る」ではなく
「有効にならない」(2 回目の notify は `P_op_e2_notify` を破る)。最終表は
`round9/merged-final.json` (`combine.py merge8`、最新の判定を取る)。

**生き残りの説明** (mutant ごとの一覧は生出力):

- `task.fsl` (218、操作の契約を完成させた後): `results/mutation/explain.py`
  (生き残りごとに変異後のモデルを作り直し、`fslc diff --depth 10` の両方向の
  refinement で比べる) と `results/mutation/taskclass.py` (組み込みカタログは
  トークンのどの出現を変えたかを言わないので、出現が複数ある行は候補が複数になる。
  `fslc verify` が退ける候補は生き残りではありえないので外す) で分類。等価 58 (意味の
  変化なし: `start` の状態検査のような冗長な guard、`wake` / `undefer` の到達しない
  分岐。生き残る `undefer ... Hooked->X` は最後の分岐 (保留されていない agent 保持の
  deferred task) で、defer はすべて agent の task を保留するのでどの状態も届かない)、
  ghost のみ 27 (`gone` / `rc` の書き込みと `reopen` の `act` の書き込みの削除。
  ステップの引数で、どの guard も読まない)、init 31 (変異後の初期状態が到達可能な
  状態か、ghost を設定するか、情報用のフィールド `confirm_asked`)、部分集合 102
  (振る舞いを減らすだけ。`close` の 4 個は出現があいまいだが、どちらの候補も振る舞いを
  減らすだけ)、上位集合 0。前回の上位集合 79 と `op` の置換 176 は消えた: `op` の
  置換はすべて、完成させた契約 (`C_ask_user`、`C_block`、`C_unblock`、`C_takeback`、
  `C_defer`、`C_close` / `C_drop` / `C_mark_feedback` に足した効果、`C_op_recorded`、
  外部イベントの `act == NoOne`) で死ぬ。release のまとまり (worker や orchestrator
  以外が blocked の task を外す) は強めた `C_release` で死ぬ。公平性に頼る根拠はない
  (`fair` の削除で生き残るものはない)。一覧: `results/task-mutation-survivors.txt`。
- `request.fsl` (14): 境界のみ 8 (型の範囲)、固定フィールドの初期値 2、ghost の
  init 1 (`received`)、`receive` でのその書き込みの削除 2。この 2 つについて
  `fslc diff` が振る舞いの追加を報告するのは action の引数を通してだけ (状態が
  `c` / `d` を無視する `receive(c, d)` のステップ)。`receive` は初期状態から 1 回
  だけ動くので、mutant の状態の列はすべて `c = 0` / `d = 0` の元のモデルの列:
  状態の列の部分集合で、禁じられた操作はなく、公平性の議論もない。14 個目は
  `withdraw_accept` (bt-rcq.52) で増えたもので、`requires` が `Accepted` ではなく
  `AwaitingAcceptance` を読む mutant: action が 2 つ目の `reject` になり、
  `Accepted -> Rejected` の辺がなくなる。振る舞いを減らすだけ (部分集合) だが、
  これを見分ける性質はない。性質は状態についてのもので、「受け入れのあとに
  却下された」ことの witness には「受け入れたことがある」という ghost が要り、
  モデルにはない (辺は conformance の vector と CLI のテストが覆う)。14 個すべて
  残る。この 1 つは既知の穴である。ほかの 13 個は変わらない。
- `routing.fsl` (38、結果の契約の後): 境界のみ 2。init 34 (変異後の初期状態が到達
  可能な状態か、ghost `by`、`tok`、`rop`、または `judge_input` が任意の値にできる
  入力 `jscore` / `lans` / `rvw` を設定するもの)。`RSetAllow` / `RJudgeInput` と記録
  された `elsewhere` のステップ 2 (等価: `elsewhere` は何も変えず、それらの操作の
  契約もそれを許す)。レビューの 2 つの mutant (closed set 外の LLM の回答で LLM を
  やり直す、Jev の Mid で Jev をやり直す) は今は `D_op_llm` / `D_op_jev` で死ぬ。
  結果の公平性に頼っていた以前の根拠は取り下げた。
- `lifecycle.fsl` (101、最終表 `round9/merged-final.json`。それぞれの根拠は
  `results/mutation/lifecycle-mutation-summary.txt`): liveness のみ 31 (`fair` を
  外すだけで遷移は足さない。公平性はスケジュールだけで、どの結果もそれに頼らない)、
  ghost のみ 29 (`woke`、`chg`、`de_done`、`low` の書き込みと `lop` の初期値。どれも
  guard は読まない: `woke` / `chg` は R14 の性質だけ、`de_done` は reachable だけ、
  `low` は操作の契約だけが読み、worker 1 つでは常に 0)、環境の部分集合 16 (fair に
  ならない環境 action を制限する: `env` が `ctx` を変えない、`env_answers` が `items` を
  変えない、`orch_dies` の phase が減る)、部分集合 10 (guard が厳しくなる、または
  証明済みの invariant のもとで満たせなくなる: 停滞か、有効にならないステップ)、等価 7
  (証明済みの invariant から論じる)、init 到達可能 7、許容 1 (resume 後に古い最後の
  action が残る。E3 は STOP の種類を見る)。部分集合、環境の部分集合、等価の生き残りは
  すべて、その action に届く worker 1 つのすべての variant で判定した (第 9 回)。
  見直しの結果: 誤った結果を公平性や liveness で言い逃れる根拠はない (停滞は進行の
  欠如で、mutation の外で深さ上限つきの `leadsTo` が検査する)。worker 1 つのどの
  variant でも、述べた契約の外の操作をする、または外のステップに届く生き残りは残って
  いない。この主張の以前の形 (第 8 回) は m883 と m716 について誤りだった (判定した
  variant が少なすぎた)。2 つとも今は死ぬ。worker 2 つでの振る舞い (`e2_done`、
  `s6_done` の `forall` の guard) はまだ worker 1 つでだけ判定している。他の分類の、
  以前の回から引き継いだ判定はその回の variant と性質を使ったので、kill rate は下限。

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
- S6: ok で resume した後に再び absent になった session は stopped にし、失敗
  1 回に数える。3 回失敗すると REPORT する (spec 付録 A S6)。crash のループで
  S6 が終わらないことはない。
- routing: 3.5 のとおり、RULE_REVIEW はその role の次の action (新しい判断を先に
  始めない)。Jev と LLM の精度、しきい値、「Jev には短い事実だけ」はモデルの外。
- task の権限の性質 A1-A13 は、参照 wrapper のルールをそのコメントどおりに
  述べたもの。A3b と A6 は 3.2 が厳しくした 2 つのルール (T1、T2) に従い、
  モデルの `defer`、`undefer`、`drop` もそれに合わせて変えた。lifecycle の `sr`
  は、L1 が STOP ごとに記録するレコード id を表す。
- ghost 変数 (task の `act`、`gone`、`rc`、`op`、routing の `by`、`tok`、request の
  `received`、lifecycle の `lop`、`low`、`woke`、`chg`、`to4`、`de_done`、`ret_done`)
  はどの guard も読まない。`AUX_*` の invariant は帰納法の補助で、spec の性質では
  ない。

## 直近の回の状況

直近の回は、結果に対する公平性を見直し、すべてのモデルの mutation の生き残りを
2 つの問いで見直した: (a) 根拠が誤った結果を公平性や liveness で言い逃れていないか、
(b) mutant が spec の禁じる操作をするか、禁じるステップに届くか。この回は完了し、
残っている作業はない。

- routing: 段の結果は環境の入力 (`jscore`、`lans`、`rvw`) で、各手順の結果は
  実行した操作に対する性質 (`D_op_*`)。公平性はスケジュールだけを扱う。91.4 % が
  killed。生き残り 38 個は境界 / init / 等価。
- task: 操作の契約を完成させた (すべての操作の前提と効果、および `C_op_recorded`)。
  `C_release` は、blocked の task を外せるのを、離脱を確認した保持者について
  orchestrator だけに限る。check、induction、深さ 10、組み込みカタログ全数の
  mutation を再実行した: 79.5 % が killed。生き残り 218 個は等価 (58)、ghost のみ
  (27)、init (31)、部分集合 (102)。振る舞いを足すものはない。
- request: `withdraw_accept` を足した (bt-rcq.52: `Accepted -> Rejected`、却下 1 回と
  して数える)。`Q_accepted_final` は `Q_accepted_leaves_only_rejected` になり、
  `terminal { st == Accepted }` は外した (accepted はもう終端ではない)。check、深さ 16、
  帰納法 (すべての invariant、trans、順位つき leadsTo が proved)、mutation をやり直し、
  conformance の fixture も作り直した。93.7 % が killed。生き残り 14 個は残る
  (これまでの 13 個と、上に書いた 1 個)。
- lifecycle: resume の結果 (`rok[w]`) と handoff の項目 (`items`) は、fair に
  ならない `env_answers` が決める環境の状態。`s6_resume` と `e6` はスケジュールと
  してだけ fair。見直しで `P_op_e1`、`P_op_roll_fresh`、`P_op_env_answers`、
  (第 9 回) `P_s6_reconciled` を足した。check、induction、深さ 32 は通る。liveness の
  実行 (`env_answers` を入れたときに作り直した variant で再実行) の後に足したのは
  `trans` の性質だけなので、モデルの振る舞いと liveness の結果は変わらない。
  `results/variants/` の variant の写しは新しい 4 つの `trans` の性質より前のもの。
  第 9 回の後の mutation: 89.9 % が killed (判定 1000 個のうち 899 個)。生き残り 101 個は
  liveness のみ (31、`fair` の削除)、ghost のみ (29)、環境の部分集合 (16)、部分集合
  (10)、等価 (7)、init 到達可能 (7)、許容 (1)。

- lifecycle の中断と再開 (bt-yjg): フェーズ `Paused`、種別 `KPause`、操作 `begin_pause` /
  `begin_resume` を足した (日の machine の中断は E1-E4、E7、Paused。再開は S2-S6、S9、
  S10。`start` は Paused からも合法で、別の日の再開がこれにあたる)。worker は away の記録
  を使うので、`decide()` と停止の種別は変わらない。check、induction (全 invariant と `trans`
  を unbounded で proved)、深さ 32 (verified。新しい証跡 3 つに到達) と、main の liveness
  (深さ 12、`results/lifecycle-live-running-d12.txt`) を再実行した。
  `results/variants/` の worker 1 つの liveness variant は現在のモデルから作り直して
  再実行した (`lifecycle-live-away-w1-d12.txt`、`lifecycle-live-off-w1-d14.txt`、
  `lifecycle-live-e3w-w2-d10.txt`。すべて verified、bounded)。mutation の round 10
  (`results/mutation/round10-pause.txt`): catalog を作り直し (1101 個)、`begin_pause`、
  `begin_resume`、`e1`、`e3_complete`、`e4`、`e7`、`start`、`s6_done` の 214 個を、中断用
  の variant と従来の variant で判定した。205 個を kill、9 個が生存し、すべて分類した
  (`fair` の除去 5、`chg` の ghost 書き込み 2、`start` の subset 1、同値の
  `ret = false` 1)。ほかの action の mutant は以前の判定のままなので、上の 89.9 % は
  計算し直していない。適合性のフィクスチャ (深さ 1) と witness のフィクスチャは作り直した。

mutation の判定の既知の穴 (この回の残作業ではない): lifecycle の mutant は worker
1 つの variant でだけ判定した (worker 2 つの variant は時間の予算内で実行しなかった)。
liveness のみ、ghost のみ、init 到達可能、許容の生き残りと、killed の多くは以前の回の
判定 (variant が少なく、その回の性質) を引き継ぐ。そのため lifecycle の kill rate は
下限。

## 欠陥

最初のレビューで見つけた欠陥 (D1-D6、T1、T2) は spec の本文で修正され、モデルは
それらを通る性質として検査する:

| 修正 (spec の節) | 検査する性質 |
|---|---|
| D1 E2 は、このレコードの実体のもとですでに STOP <k> を受けた worker を飛ばす (付録 A E2) | `P_r14_no_repeat_stop`、`P_stop_instance`、`R_e2_skips_stopped` (lifecycle) |
| D2 R14 は、入力スナップショットが等しいときだけ空の起床を数える (1 章 R14) | `P_r14_no_empty_wake` (lifecycle) |
| D3 deferred は日付つきの待ちか人が保持する待ちで、別の task を待つことはない (3.2 Task) | `E8_deferred_dated`、`E2_defer_entry`、I8 (task) |
| D5 resume 後に再び absent になった session は S6 の失敗 1 回に数える (付録 A S6) | `P_s6_absent_again_counts`、`L_day_start` (lifecycle) |
| D6 RULE_REVIEW はその role の次の action で、人の gate の回答の後も同じ (3.5) | `D_review_before_next`、`D_llm_then_review`、`D_human_then_review` (routing) |
| T1 worker が defer / undefer できるのは自分が保持する task だけ (3.2 Task) | `A3b_worker_scope`、`A3c_worker_undefer_own`、`A3c_handback_by_holder` (task) |
| T2 user-feedback の task を閉じる・drop するときは recheck を記録する (3.2 Task、R15) | `A6_feedback_recheck` (task) |

モデル化していないもの:

- **D4** (付録 A 冒頭: trigger が無効な間に失敗したステップは次の day start で
  再試行する)。ステップの失敗は lifecycle モデルにないので、このルールは検査して
  いない。

残る読み方の選択 (一方でモデル化した。他方を意図するなら spec に書く):

- **A6 と user。** モデルは、user が自分の user-feedback の task を recheck なしで
  閉じることを許す (フィードバックの出どころが user のため)。3.2 は「user-feedback
  の task を閉じる・drop するには recheck の記録が要る」とだけ書き、actor を
  挙げていない。
- **D3 と日付のない usage 待ち。** モデルは参照の日付のない usage defer
  (`until = false`) を外した。defer はすべて日付つきで、usage 待ちは usage の
  リセット時刻を日付として持つ。baton が日付のない usage 待ちを残すなら、3.2 に
  書く。
