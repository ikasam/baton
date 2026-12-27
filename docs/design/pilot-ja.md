# baton 試験運用の手順書（bt-rcq.9）

試験運用は spec §6 の 3 と 4。baton が、baton 自身の task（label `baton`）で実際の worker を 1 本だけ動かし、
ほかは今の orchestrator が配車する。独立した評価者（codex-audit、O6）が L1〜L6 を記録として受け入れる。
観測はその受入から始まる（過去の分は遡らない）。L7（OTel collector）は試験運用に含めない（spec §6 の 4 の試験運用の
例外。O8 は S9 で collector を起動するが、collector が設定されていなければ S9 は `not_configured` を記録する）。L7 と
collector の受入は、周期 trigger の形（O5）と一緒に bt-rcq.10 の切り替えの項目とする。試験運用では collector を起動しない。試験運用の task への sweep や patrol の警告は雑音として受け入れ（O7）、
件数だけを記録する。

「実運用の手順」から下は、ユーザーのマシンまたは実際の task DB を変えるので、ユーザーがゲートに答えた後に
だけ行う（この手順書を付けた 1 つのゲートにまとめる）。それより上は、実運用に触れずに済ませて検証してある。

## 準備済み・検証済み（実運用の変更なし）

- `dispatch-policy.json` の `scopeLabel`: baton は、その label を持つ task だけを配車する。持たない task は
  `next`・`baton dispatch`・tick・notify のどれでも範囲外（README「Dispatch, notify and throttle」）。
  テスト: `test/dispatch_scope_test.ts`。
- `scripts/release.ts`: tag を repo の外に build し（`git archive` と `deno compile`）、使う release を切り替え、
  戻す。テスト: `test/release_test.ts`。sandbox の clone と root で実機の通しを試した（install、switch、
  `bin/baton` 経由の実行）。
- 試しに動かすコマンド（sandbox の root `R`、tag `T` を持つ git ディレクトリ `G`）:

```
deno run --allow-read --allow-write=R --allow-run=git,tar,deno scripts/release.ts install T --root R --repo G
deno run --allow-read --allow-write=R --allow-run=git,tar,deno scripts/release.ts switch T --root R
R/bin/baton day status --state-dir <使い捨てのディレクトリ>
```

## ゲートでユーザーに尋ねること（どれも実運用の変更）

1. `main` への **tag**（orchestrator が作って push する。baton の自己ホストの規則: 動く baton は固定した
   release で、編集中の worktree ではない）。
2. どの repo の中にもない **install 先**（例: `$HOME/.local/share/baton`）と、`<root>/bin` を orchestrator と
   worker の session の PATH に入れること（profile か起動側の変更）。
3. **実際の state ディレクトリ**（`$HOME/.local/state/baton`、最初の実行で作られる）と、その中の方針ファイル（下記）。
4. 実際の task DB の試験運用の task への **label `baton`**（今の sweep からも見える task への書き込み。状態は
   通常のまま、I1〜I10）。
5. **実際の worker 1 本**。baton が Herdr 経由で試験運用の task に対して起動する（実際の session、実際のモデル使用量）。
6. 毎日の **orchestrator の新しい session 名**を起動側に付けさせること（bt-rcq.7）。baton の業務開始は、業務終了の段を
   実行していない session の最初の `next` で始まるので、前日と同じ名前を再利用すると `STOP day_end` が返り続ける。

ゲートには、それぞれについて、何が変わるか、どう戻すか（下記）、推奨を書く。

## 実運用の手順（ゲートの後）

1. install: 項目 2 の root で `release.ts install <tag>`、続けて `release.ts switch <tag>`。
   `release.ts status` と `<root>/bin/baton day status --state-dir <state dir>` で確かめる。
   試験運用の 2 つ目の release は tag `pilot-2`（commit `2f7505e`、ゲート bt-8lm）。
2. 方針ファイル `<state dir>/dispatch-policy.json`:
   `{"scopeLabel":"baton","maxWorkers":1,"cwd":"<worker が作業する baton の checkout>","workspace":"baton","userActors":["<ユーザーの bd actor 名>"],"containerEpics":["bt-2sh"]}`。
   `containerEpics` は試験運用の容れ物の EPIC `bt-2sh`（task を入れるだけで、worker は持たない）を載せる。
   載せないと、すべての EPIC が全期間で dispatch 3 回までになる。全期間の上限を持つ build に切り替える
   **前に**、実運用のファイルに追加する。そうしないと `bt-2sh` の下の配車が止まる。
   `maxWorkers: 1` が試験運用の worker 1 本。`scopeLabel` が無いと baton はすべての task を配車してしまう。
   `workspace` は新しい worker を作る Herdr workspace の label（司令塔は別の workspace で動くため、
   無いと worker は司令塔の隣に起動する）。その label の workspace がちょうど 1 つでなければ、
   worker は作られない。
3. 試験運用の task に label を付ける: 実際の DB で `bd label add <task> baton`（生のコマンドが拒否されたら
   status wrapper の同等の subcommand）。最初は 1 つから。label は task 自身に付ける: 子は epic から継がず、PLAN は
   子を継承する label 無しで作るので、試験運用の EPIC の plan ファイルの子にはすべて `"labels":["baton"]` が要る。
   無いと、その子は範囲外のままで、原因が見えないまま試験運用が待つ。
4. orchestrator を新しい session 名で始める: `baton next --as orchestrator --session <name> --beads-dir <live db>`
   を実行し、出力どおりに動く。自己登録した orchestrator は adapter の handle を持たないので tick で起こせない。起動側が
   自分で `next` を実行する（未決の項目、bt-rcq.10）。
5. `baton tick --beads-dir <live db> --claude-dir <claude の設定ディレクトリ>` を手で実行する（O5: 試験運用中は
   cron を作らない）。例えば worker が idle のとき、または orchestrator が待っているとき。
6. `next` が出す `DISPATCH` が worker を 1 本作る（`baton dispatch <task> --to w-1 --create ...`）。worker は
   `baton next --as worker --session w-1` を実行し、出力どおりに動く。
7. 業務終了: 出力される `baton day e1..e8` の段に従う。次の日は新しい名前で始める（項目 6）。
8. 毎日 bt-rcq.9 に記録する: label `baton` の task への sweep・patrol の警告の件数（O7）、人間の手が要った事、
   `baton report` の出力。

## 最初の受入から得た運用規則（bt-rcq.55）

bt-yjg の実配車の独立受入で L1〜L5 に不足が見つかった。コードの修正は別 PR（L1 の started 行、L2 の
unclassified の根拠、L4 の orchestrator の pane）。下は運用で塞ぐ分。すでに書かれた記録は書き換えない。

- **L5 usage（標本が 36 分前だった。限度は 15 分）。** baton は usage を自分では集めない（baton の外の
  スクリプトを呼ぶことになる）。不明な読みは配車を止めない（spec §1、変えない）。そこで
  `baton next --as orchestrator`、DISPATCH を出し得る session の `baton next --as worker`、`baton tick` の
  どれも、直前に集め直してから走らせる: `<usage_gate.ts> --json | baton usage collect --file /dev/stdin
  --state-dir <state dir>`。cron でも手動の tick でも同じ包みで走らせる。collect が 1 で終わると古い
  `usage.json` が古びて `unknown` になる。その旨を task に書き、推測の数字は書かない。受入は L5 の
  `unknown` を不足と読むので、新しい collect の無い配車は受入の証拠にならない。
- **L3 request の帰属（R3 / R15）。** 毎回ユーザーの bd actor を名指しする: `dispatch-policy.json` に
  `"userActors":["<ユーザーの bd actor 名>"]` を置く。手で作った試験運用の task には `request_ref` が無く、
  その上のユーザーのイベントは R3 で unmatched のまま残る。配車の窓ごとに `baton report --beads-dir <live
  db> --since <観測開始>` を走らせ、unmatched に出たユーザーのイベントそれぞれに `baton event-disposed
  <journal-id> <request id | none> --session <name>` を走らせ、何だったか（gate の回答、コメント）を書く。
  `none` は何にも帰属させないので、数が下がることは無い。task が request から来たなら request id を渡す。
- **L4 orchestrator の状態。** orchestrator を Herdr の中で起動し、環境に `HERDR_PANE_ID` が入るようにする。
  `next --as orchestrator` がその pane の状態を記録する（読むだけ。baton は orchestrator を起こせないまま、
  手順 4）。Herdr の外では `not_read` のまま。同じ orchestrator の session が走らせた `tick` も同じ pane を読む。
- **L4 worker の状態。** worker は install した release を走らせ、`src/cli/main.ts` は走らせない。install した
  release は `<root>/bin/baton` を絶対パスで印字する（bootstrap prompt と印字するすべての行）ので、worker は
  PATH に依存しない。`--allow-run` を絞って（`herdr` なしで）ソースを走らせた worker は、自分の状態を
  `unknown` と記録した（bt-2sh.6）。読み取りが `unknown` なら `reason` に理由が出る。
- **L1 / L2。** 印字された行は包まずそのまま走らせる。`baton dispatch` は `started` 行を最初に書き、WORK の
  `started` 行は `baton done` が書く。修正 PR が入った tag を install すれば規則は要らない。classifier が読めな
  かった tool 使用は `audit.jsonl` に program 単位で載る（`what`）。受入で判断し、隠さない。
- **前の orchestrator が終わっているとき。** 1 日の終了（手順 7）をせずに orchestrator が終わると、その記録は
  `working` のまま残り、開いた stall は R6 で伸び続ける。次の 1 日の開始は作業を引き継ぐが、記録と stall は
  閉じない。今の orchestrator で `baton next --as orchestrator` を一度走らせてから、
  `baton session retire <前の session> --beads-dir <live db>` を実行する。今の orchestrator が作業を引き継ぎ、
  記録は `retired` になり、stall は閉じる。それまでに続いた時間は R6 に残る。閉じた後を `--since` にした
  report には入らない。

## 試験運用中に見るもの（これまで実物では試していない）

- 実際の Herdr の `stop`（RETIRE）と、実際の retrospective hook の process 起動（hook は `policy.json` の
  `retrospective_hook`、絶対パス。ここまでは fake で試験）。
- 実際のネットワークでの `gh pr view` と、その 10 秒・20 秒の制限（EPIC の close）。
- adapter の session が予期せず終了した worker（3 回 stop に失敗すると L6 `stuck`）。
- `baton report` の `unknown` は pass ではない: どの記録が無いかを書き留める。

## 受入と観測の開始

評価者（codex-audit）には、state ディレクトリの L1〜L6 の記録（action log、session registry、spec §3.1 にある
ほかの記録）と `baton report --state-dir <state dir> --beads-dir <live db> --container-epic bt-2sh --beads-events <bd events export のファイル>` の出力
（`bt-2sh` は試験運用の容れ物の EPIC。worker が一度も持っていなければ、R11 (3) は外したものとして一覧に出す）を渡し、受入を bt-rcq.9 のコメントとして書いてもらう。baton を作った
worker は書かない。評価者が記録を受け入れると言った時点のコメントの時刻が観測の開始で、bt-rcq.9 に 1 行
（`observation start: <RFC3339>`）で記録して、bt-rcq.9 を閉じる。不足を指摘されたら task にして試験運用を
続け、もう一度評価を頼む。

## 戻し方

- 悪い release: `release.ts rollback --root <root>`（前の tag が current に戻る）。
- baton の配車を止める: `scopeLabel` を、どの task も持たない label にするか、試験運用の task から label を外す。
  worker を止める。今の仕組みは、そのまま動き続ける（凍結されているだけで、退役していない）。
- baton が持っている試験運用の task: ほかの止まった task と同じく、今の道具（`bd` の status・assignee）で手放す。
