# API設計

OpenAPI 3.1 `/openapi.json` が機械可読の正本。Swagger `/docs` はローカル配信（CDN不要）。すべての `/api/*` は `Authorization: Bearer <API_TOKEN>`。UUID形式、Zod strictによる未知キー拒否、サイズ上限、エラーJSON `{error:{code,message}}`。認証トークンはクエリに渡さない。

| Method / path                                      | 入力                                                                         | 成功                        | 副作用                                                     |
| -------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------- |
| GET /health                                        | なし                                                                         | 200 生存確認                | なし、公開                                                 |
| GET /api/ready                                     | Bearer                                                                       | 200/503 DB/S3確認           | 読取のみ                                                   |
| GET /api/profiles                                  | Bearer                                                                       | 200 管理者設定プロファイル  | なし                                                       |
| POST /api/files                                    | multipart file(STL/STEP)                                                     | 201 File UUID               | モデル保存                                                 |
| GET /api/files/{uuid}                              | UUID                                                                         | 200 メタデータ              | なし                                                       |
| GET /api/files/{uuid}/download                     | UUID                                                                         | 200 binary                  | 読取のみ                                                   |
| POST /api/slices                                   | JSON fileId または multipart file、name?/options?/parentId?/baseId?/comment? | 202 Job + Location          | 保存・キューのみ、印刷しない                               |
| GET /api/slices/{jobId}                            | UUID                                                                         | 200 Job                     | なし                                                       |
| GET /history                                       | なし                                                                         | 200 履歴画面                | 認証なし、物理操作なし                                     |
| GET /history/data                                  | q?（名前検索）、cursor?（結果UUID）                                          | 200 最新24件・次ページUUID  | readyスライスの限定情報のみ、物理操作なし                  |
| GET /history/{uuid}/latest                         | 初版の結果UUID、resolve=json（任意）                                         | 302 正規URL または 200 UUID | 必要時のみプレートIDを割り当てる                           |
| GET /history/{uuid}/versions                       | 初版の結果UUID                                                               | 200 版の配列                | LAN公開、SQLite読取のみ                                    |
| GET /printers/status                               | なし                                                                         | 200 印刷先名・状態          | 認証なし、Studioクラウド状態読取のみ                       |
| GET /api/files/{uuid}/gcode                        | UUID                                                                         | 200 text/plain              | G-code抽出のみ                                             |
| GET /api/printer/status                            | Bearer、StudioでprinterId                                                    | 200 プリンター/AMS状態      | 状態読取のみ、5秒以内のキャッシュ                          |
| POST /api/printer/upload                           | JSON fileId                                                                  | 200 転送結果                | プリンターのストレージへ書込、機構を動かさない             |
| POST /api/printer/print                            | JSON fileId/options、Idempotency-Key(UUID)                                   | 200 操作結果                | 機器動作・加熱・造形開始                                   |
| POST /api/printer/stop                             | JSON {}、Idempotency-Key(UUID)                                               | 200 停止操作結果            | 現在の印刷をキャンセル、終了動作が続くことがある           |
| GET /api/printer/operations/{operationId}          | UUID                                                                         | 200 操作の確定/不確定結果   | なし                                                       |
| POST /api/printer/operations/{operationId}/resolve | outcome + inspectionNote                                                     | 200 更新結果                | 実機を確認した管理者がunknownを解決、機器は動かさない      |
| GET /preview/{uuid}                                | UUID                                                                         | 302 正規URLへ               | トークン入力なし、物理操作なし                             |
| GET /preview/{uuid}/{previewUuid}                  | プレートUUID、プレビューUUID                                                 | 200 React shell             | トークン入力なし、物理操作なし                             |
| GET /preview/{uuid}/data                           | UUID、previewId?                                                             | 200 統計・表示名・印刷可否  | readyスライスだけ、物理操作なし                            |
| GET /preview/{uuid}/gcode                          | UUID、previewId?                                                             | 200 text/plain              | 選択したG-codeの抽出のみ                                   |
| GET /preview/{uuid}/thumbnail                      | UUID、previewId?                                                             | 200 SVG                     | 選択したG-codeの上面図、物理操作なし                       |
| GET /preview/{uuid}/download                       | UUID                                                                         | 200 binary                  | プレート集合の保存済み本体だけ                             |
| GET /preview/{uuid}/external-storage               | readyスライスUUID                                                            | 200 devices一覧             | USBの検出のみ、マウントなし                                |
| POST /preview/{uuid}/external-storage              | UUID、Origin、JSON `{storageId}`                                             | 200 filename/bytes          | 指定USBを必要時マウントし、最新のプレート集合3MFを書き込む |
| GET /preview/{uuid}/printer                        | readyスライスUUID、previewId?、StudioでprinterId                             | 200 プリンター/AMS状態      | 状態読取のみ、識別子や生テレメトリを返さない               |
| POST /preview/{uuid}/print                         | UUID、previewId?、Origin、Idempotency-Key、空または印刷設定JSON              | 200 操作結果                | 確認済みブラウザ操作、転送・加熱・造形開始                 |
| GET /preview/{uuid}/print/{operationId}            | readyスライスUUID、previewId?、操作UUID                                      | 200 操作結果                | 指定プレビューの記録の読取のみ                             |
| POST /mcp                                          | MCP JSON-RPC、Bearer                                                         | MCP初期化・用途案内         | 案内のみ。ファイル・API・プリンターへアクセスしない        |

ブラウザ用 `/history`・`/history/*`・`/printers/status`・`/preview/*` は信頼するLAN内でトークン入力なし。履歴はreadyのスライス結果UUID、表示名、作成日時、形式、推定時間、フィラメント量に加え、割当済みのプレートUUID・プレビューUUID・枚数を新しい順に24件ずつ返す。任意の`q`は表示名と元モデルのファイル名を検索する。`cursor`には同じ検索条件で取得した前ページ最後の結果UUIDを指定する。詳細は[複数プレートのプレビュー](#複数プレートのプレビュー)を参照。モデル本体、スライス設定、API_TOKEN、プリンター情報は`/history/data`に出さない。プレビューは指定UUIDのreadyスライス結果と限定されたプリンター/AMS状態だけを公開する。印刷はOriginが要求URLのoriginと一致することを検証し、Originなし/不一致は403。本文は空、またはContent-Type application/jsonの`{printerId?, useAms, amsMapping?}`のみ。未知キー・不正な形式は400、1KiB超は413。ブラウザが自動送信するOriginとクライアント側で保持するIdempotency-Keyを使用する。CORSを許可せず、AI用API_TOKENをUI・URLへ渡さない。

`SliceOptions.printerProfile`は`a1-mini-0.4`（既定、180mm）または`p2s-0.4`（256mm、255mmモデル対応）。`GET /api/profiles`は両方を返す。全プレートは同一機種を使用し、不一致の追加は409 `printer_profile_mismatch`。現在のLAN印刷はA1 mini向けで、P2S成果物のupload/printは同じ409で副作用前に拒否する。

ブラウザの GET /preview/{uuid}/data はスライスの機種を返す。Studio モードでは選択用の `printerChoices` に登録済みの最大8台の id、name、profile を返す。印刷可能な `printTargets` は現在のスライスと同じ機種に限り、amsSlots と externalSpool を含む。異なる機種への変更は再スライス後に新しい結果の printTargets と照合する。既存成果物の機種既定値は A1 mini。

`POST /preview/{uuid}/slices?previewId=...`は同一Origin・Content-Type application/json・1KiB以内の厳密な`{"printerProfile":"p2s-0.4"}`を受け付ける。Originなし/不一致は403。保存済み元モデルと設定を再利用し、機種だけを変更した独立ジョブを202で返す。任意モデルID、CLI引数、他の設定は受け付けない。通常の単一スライスキューと上限を適用する。`GET /preview/{uuid}/slices/{jobId}?previewId=...`で同じ元モデルのジョブの`id/state/resultFileId/error`だけを取得する。別モデルは404、キュー上限は409、再利用できる元モデル/設定なしは409。元のプレート集合を変更せず、印刷・転送は行わない。画面から離れても受け付け済みジョブは続行する。

`POST /api/slices` の任意の `name` はJSON・multipartの両方で受け付ける。前後空白を除いた1～80文字で、制御文字は拒否する。ジョブと完成した成果物に保存し、履歴・プレビューに表示する。省略時や既存データは元モデルのファイル名を表示する。名前の指定は印刷・スライス設定を変更しない。

STLは三角形100万個以下とし、座標は有限値を要求する。ASCII STLの各座標トークンは最大1024バイト。アップロード時の検証は約64 KiBごとにイベントループへ制御を戻し、全頂点のマッチ配列を保持しない。不正な入力は400を返す。

`GET /api/files/{uuid}/gcode` と `GET /preview/{uuid}/gcode` は通常G-code、またはコンテナ内の選択した`Metadata/plate_N.gcode`全体を返す。総行数での拒否や途中切り捨てはない。展開後の容量が`MAX_PREVIEW_MB`（既定32MiB、設定範囲1〜32）を超えると413。1行のコメント64KiB・コマンド4KiBやZIP構造の違反は422。元の成果物のダウンロードにはプレビュー容量上限を適用しない。

`POST /mcp` は Streamable HTTP のJSON-RPC入口で、Bearer認証が必要。本文の実バイト数は16 KiBまでで、超過時は413を返す。`pi_wedge_workflow` ツールがサービスの用途、`/docs`・`/openapi.json`、完了したスライスを開く `/preview/{resultFileId}` を案内するだけで、モデルのアップロード・スライス・印刷は実行しない。ユーザー向けプレビューURLはサーバーのmDNS名を優先し、利用できなければLAN IPを使う。`localhost` とループバックアドレスは提示しない。接続手順とツールの想定利用は [MCPガイド](mcp.md) を参照。

主なエラー: 400 schema/invalid_file、401 unauthorized、403 forbidden_origin、404 file/job/operation不存在、409 not_ready/wrong_kind/queue_full/idempotency_conflict/printer_busy、413 too_large、415 unsupported_format、422 invalid_gcode/archive、502 printer_error、503 dependency_unavailable、504 printer_outcome_unknown。詳細は各OpenAPI応答に記述。

ジョブ状態: queued→running→succeeded|failed。succeeded時だけresultFileIdが参照可能。エラーはcode/message、推定時間/材料は未取得時null。スライス結果本体は直接返さない。
印刷操作: pending→accepted|failed|unknown。MQTT ACKはコマンド受付で、造形完了ではない。Idempotency-Keyは恒久保存、同一内容なら以前の結果を返し、別内容は409。pending/unknownの再送はしない。結果不明時はプリンター画面で確認してから新しい操作を判断する。

印刷時は選択プレートの元モデルのファイル名をジョブ名に使う。スライス時の表示名は使わない。Studio では操作ごとの識別子を末尾に付けて Bambu Cloud に送る。LAN では MQTT の `subtask_name` に設定し、FTPS 転送先は結果 UUID のままとする。命名規則は[印刷時のジョブ名](printer.md#印刷時のジョブ名)を参照。

停止APIはBearer・UUIDのIdempotency-Key・空のJSONオブジェクト`{}`を必須とし、本文の未知キーを拒否する。ファイルを転送せず、固定のprint.stopを送る。停止結果は`{id, action: "stop", state, createdAt, error}`。pending→accepted|failed|unknown、HTTP 200/502/504は開始と同じ。acceptedは停止要求の受付で、完全停止の確認ではない。GET operationsとPOST resolveは開始・停止双方の操作を返す。停止しても開始操作の受付履歴を書き換えない。

キーは開始・停止で共有する名前空間とし、同じキーを別の動作に使うと409。同じキーの再呼出しは保存した状態を返し、pending/unknownを再送しない。未解決の開始があっても、実行中の転送・MQTT交換がなければ明示的停止を受け付ける。未解決の停止があると新しい停止・開始キーを409で拒否し、実機確認後に既存resolveで解決する。プリンター操作は直列なので、他の通信処理中は停止もprinter_busyで拒否する。起動時のpending停止はunknownに復旧する。

ACKは同一sequence_idと結果で照合し、commandが省略された応答にも対応する。resultの大文字小文字を区別しない。MQTT診断ログは操作UUIDで追跡し、秘密を伏せた要求・照合対象外も含む応答・送信完了・交換の終了理由を記録する。開始のレスポンス形式を維持し、操作照会・解決には停止操作のレスポンス形式を追加する。
任意設定は許可リスト（brim/wallLoops/topShellLayers/bottomShellLayers）に限定。 `options.settings.brim` を `false` にするとブリムを無効化し、`true` にすると自動ブリムを使う。省略時は工程プロファイルの設定を使う。プレビューで機種を変更して再スライスするときも、保存された明示指定を引き継ぐ。ユーザー定義G-code・CLIパス・任意JSON設定は受け取らない。

### Studioモード

状態・AMS・受付照合は [専用サービス](printer.md#クラウド状態サービスの導入) と公式プラグインのクラウド経路を使う。本体への LAN 接続は行わない。機器ごとの完全な状態通知だけを使い、送信後にジョブ名を確認する間も再要求は状態読取に限る。

ヘッダー用の `GET /printers/status` はUUID不要。登録順に最大8台の `name` と `state` だけを配列で返す。Studio印刷が無効なら空配列。各機器のクラウド状態を並行して読み、印刷開始前の待機判定と同じ `IDLE`・`FINISH`・`FAILED` は `ready`、他の動作中の状態は `busy`、状態を取得できない機器は `offline` とする。進行中の読取と取得後5秒間の結果をブラウザ間で共有する。AMS情報や機器識別子は返さず、印刷前の確認には使わない。

Studio モードのAMS状態取得は printerId クエリ、印刷は options.printerId（ブラウザ本文では printerId）で印刷先を選ぶ。公開プレビューの状態取得はスライスと同じ機種に限る。「印刷開始」で確認ダイアログを開いてから、選択した印刷先の最新状態を取得する。例は {"printerId":"workshop-p2s","useAms":true,"amsMapping":[5]}。AMS の番号は 4 × ユニット番号 + トレイ番号で、外部スプールは useAms:false とする。印刷には 1 枚の単色 PLA スライスを送る。

Studio モードの印刷結果は、受付を対象機器のテレメトリで操作ごとのジョブ名と照合できた場合に accepted、送信後に照合できない場合に unknown とする。GET /preview/{uuid}/print/{operationId} は操作の成果物と選択枚が一致する場合にだけ記録を返す。実機確認後の管理者 resolve の結果も反映する。Studio は転送専用 API、停止 API、既定以外の印刷オプションに 409 printer_operation_unsupported を返す。未登録の供給元は studio_supply_unsupported。画面の一致を確認できない時は studio_preparation_failed を返す。設定は[Studioバックエンド](printer.md#bambu-studioバックエンド)を参照。

## 使用例

停止要求のHTTP例（Bearerと新しいUUIDキーを指定する）:

```http
POST /api/printer/stop
Authorization: Bearer <API_TOKEN>
Idempotency-Key: 0198cdf0-b8f1-4de0-8d67-2d9e95ed019c
Content-Type: application/json

{}
```

受付成功の例:

```json
{
  "id": "0198cdf0-b8f1-4de0-8d67-2d9e95ed019c",
  "action": "stop",
  "state": "accepted",
  "createdAt": "2026-10-14T00:00:00.000Z",
  "error": null
}
```

トークンはHTTP Authorizationヘッダーに指定する。以下の環境変数はクライアント側で設定する。

```bash
export PI_WEDGE_URL=http://raspberrypi.local:3000
# TOKENには管理者が設定したトークン、MODEL_ID/FILE_ID/JOB_IDには各APIのUUIDを設定
curl -H "Authorization: Bearer $TOKEN" "$PI_WEDGE_URL/api/profiles"
curl -H "Authorization: Bearer $TOKEN" -F file=@model.stl "$PI_WEDGE_URL/api/files"
curl -H "Authorization: Bearer $TOKEN" -F file=@model.step -F 'options={"layerHeight":0.2,"infillDensity":15}' "$PI_WEDGE_URL/api/slices"
curl -H "Authorization: Bearer $TOKEN" -F file=@model.step -F 'name=収納ケースのふた' "$PI_WEDGE_URL/api/slices"
curl -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data "{\"fileId\":\"$MODEL_ID\"}" "$PI_WEDGE_URL/api/slices"
curl -H "Authorization: Bearer $TOKEN" "$PI_WEDGE_URL/api/slices/$JOB_ID"
curl -H "Authorization: Bearer $TOKEN" "$PI_WEDGE_URL/api/files/$FILE_ID"
curl -H "Authorization: Bearer $TOKEN" "$PI_WEDGE_URL/api/files/$FILE_ID/download" -o artifact.gcode.3mf
curl -H "Authorization: Bearer $TOKEN" "$PI_WEDGE_URL/api/files/$FILE_ID/gcode" -o preview.gcode
curl -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data "{\"fileId\":\"$FILE_ID\"}" "$PI_WEDGE_URL/api/printer/upload"
# 以下のみ加熱・機構動作を開始。ベッド/材料を確認し、操作UUIDをクライアントで保存してから実行。
curl -H "Authorization: Bearer $TOKEN" -H "Idempotency-Key: $OPERATION_ID" -H 'Content-Type: application/json' --data "{\"fileId\":\"$FILE_ID\",\"options\":{\"bedLeveling\":true}}" "$PI_WEDGE_URL/api/printer/print"
curl -H "Authorization: Bearer $TOKEN" "$PI_WEDGE_URL/api/printer/operations/$OPERATION_ID"
```

ブラウザは `/preview/$FILE_ID` を開くだけで表示する。AIがこのURLをユーザーへ渡す。JSONレスポンスのUUIDは手元に保存し、ジョブがsucceededになるまでpollする。unknownは結果を確認するまで新しいキーで再試行しない。
過去のスライスはLAN内のブラウザで `/history` を開く。一覧からプレビューへ移動できる。ブラウザの検索条件は`/history?q=...`へ保存し、戻る/進むでも復元する。追加ページのcursorは画面内のQueryが管理し、URLには含めない。RESTの`/history/data?q=...&cursor=...`と公開範囲は変更しない。

## AMS供給設定

`GET /api/printer/status` はBearer必須。`GET /preview/{uuid}/printer`はreadyスライスUUIDに限定したLANブラウザ用。Studio はクラウド、LAN バックエンドは本体 MQTT の pushall から`observedAt`、`gcodeState`、`amsConnected`、`currentSlot`、`externalSpoolActive`、A1 mini は最大4、P2S は最大16スロットの材料/色/装填/使用中/残量を返す。unknownはnull、残量はプリンターの報告値。機器識別子・RFID・生データは返さない。進行中の読取は同じ印刷先で共有する。Studioモードの`GET /preview/{uuid}/printer`は新しい状態を要求し、他の状態取得は成功値を最大5秒利用する。接続不可は502で古い成功値に置き換えない。

ブラウザの設定例は`{"useAms":true,"amsMapping":[0]}`（画面のスロット1）。外部スプールは`{"useAms":false}`または従来の空本文。AMS Lite単色スライスの0〜3だけを許可し、useAmsとmappingの対応を検証する。設定でスライス済み温度・材料やAMS側の登録情報は書き換えない。新しい開始要求はアップロード前にAMS状態を再取得し、装填が確認できないスロットと既知のPLA以外の材料を拒否する。同一キーの再照会は状態取得や機器送信を行わない。

Swaggerの開始API説明は、AIエージェントがモデル、フィラメント設定、AMS使用/スロット/材料/色、ベッドレベリング等をユーザーへ示し確認することを推奨する。ブラウザも選択内容を確認ダイアログに表示する。送信前にキーと供給設定をlocalStorageへ保存し、応答不達・ページ再読込でも元の要求を維持する。確定したfailed後の明示的再試行だけ新しいキーを生成する。

## 複数プレートのプレビュー

`/preview/{plateUUID}/{previewUUID}`が選択状態を表す正規URL。`GET /preview/{plateUUID}`は1枚目へ302でリダイレクトする。旧結果UUIDも同じ入口で解決する。UUID割当はSQLiteに永続化される。

`POST /preview/{uuid}/slices?previewId={previewUUID}`は同一OriginのJSON本文`{"printerProfile":"p2s-0.4"}`を受け取り、202でジョブを返す。受付時点のプレートを順に1ジョブで再スライスし、各枚の元モデル・表示名・設定を引き継いで機種だけを変える。複数枚では各枚に対応する保存済みのスライス結果が必要で、単一の3MFから複数枚を読み取っただけの集合など、元モデルや設定を特定できない場合は409 `plate_source_missing`を返す。

`GET /preview/{uuid}/slices/{jobId}`にはPOSTと同じ`previewId`を指定する。成功時の`resultFileId`は新しい集合で選択中の枚に対応し、`/preview/{resultFileId}`からその枚へ移動できる。各枚の成果物は全枚の保存が完了するまでstagingに置き、集合・プレビュー・ready状態・ジョブ成功を同じトランザクションで確定する。失敗や実行中断時は新しい成果物を破棄し、元の集合を維持する。プリンターへの転送・印刷は行わない。

`GET /preview/{uuid}/data`は`plateId`、`previewId`、`plate`（1〜100）、`plates: [{id, plate}]`、選択枚の統計、限定ファイル情報、表示名、印刷設定有無を返す。data/gcode/thumbnailおよびPOST printは任意の`previewId`クエリで枚を選ぶ（省略時は先頭）。所属しないUUIDは404、形式/未知クエリキーは400。`GET /preview/{uuid}/thumbnail`は容量制限付きG-codeの上面図SVGで、最大4096描線。1000行ごとに処理を譲り、要求の中断を確認する。抽出からSVG生成完了までプレビューの同時処理数2に数え、超過は503 `preview_busy`。ブラウザはGETのこのエラーだけを最大30回（待機合計28.75秒）再取得し、プレート切替時に待機も中断する。POSTやその他のエラーを自動再送しない。読取でプリンターは操作しない。

dataの統計は、元モデルとスライス設定を持つサーバー生成結果の`plate`（未指定時は1）が選択枚の`sourcePlate`と一致するとき、保存済みの値を返す。nullも保存済みの未知値として保持する。それ以外は従来どおり対象G-codeを容量制限内で解析する。初回UUID割当時は本体の目次を読む場合があるが、割当後の保存統計はSQLiteだけで取得する。dataの成功は本文の利用可能性を保証せず、gcode・thumbnailの取得では引き続きストレージ・容量・ZIP構造・G-codeを検証する。詳細は[プレビュー仕様](preview.md)を参照。

`GET /api/files/{uuid}/gcode?plate=N`はBearer認証を維持し、1〜100の番号を指定できる。番号省略時は最初に存在する枚、通常G-codeは1枚のみ。印刷APIの`options.plate`も1〜100を受け付け、転送前に実在を検証する。ブラウザ印刷本文は従来通りAMS設定のみで、選択プレビューをサーバーが保存済みファイルと番号へ解決する。印刷冪等キーの永続性と不明結果の再送禁止を維持する。

## スライスの版管理

`POST /api/slices` のリクエスト例。JSONの `fileId` は修正後のモデル、`baseId` は直接の派生元となる先頭プレートの結果UUID。multipartでは `fileId` を `file` に置き換え、`options` はJSON文字列にする。ジョブに `baseId` と `comment` を保存する。

```json
{
  "fileId": "0198cdf0-b8f1-4de0-8d67-2d9e95ed019c",
  "baseId": "db942ed5-7a3f-486d-b36a-86a926e578c2",
  "name": "収納ケースのふた",
  "comment": "穴径を変更"
}
```

- `baseId` はreadyな先頭結果に限る。以前の版や既存の単独結果を指定できる。省略すると同一モデル・同名でも独立する。指定時は新しいプレート集合を作り、親の追加プレートは引き継がない。成功した順に初版を1として系列内で採番する。既存の親子関係は変更しない。
- `comment` は初版から任意。前後空白を除いた1〜80文字の1行。**信頼するLAN内で認証なしに読める。** 追加プレートの `parentId` と `baseId` または `comment` の併用、不正なUUID・コメントは400。派生元ファイルの不存在は404、未準備、モデル、追加プレートの指定は409。multipartも保存前に検証する。
- `GET /history/data` はSQLiteだけで系列ごとに1件を返す。`rootId` は初版、`id` は最後に成功した版の結果UUID。単独なら同じ値。最新版の先頭プレートの表示名・元モデル名を検索し、日時とUUIDの降順で24件ずつ返す。日時、形式、統計、カーソルも最新版を使用する。割当済みなら同じ版の `plateId`、先頭の `previewId`、全枚数 `plateCount` も返す。コメント、元モデルUUID、設定、トークンは含めない。
- `GET /history/{rootId}/latest` は要求時点で版番号が最大の版を選び、先頭プレートの正規URLに302で移動する。単独ならその結果を使う。`?resolve=json` では同じ行き先を `{plateId,previewId}` で返す。
- `GET /history/{rootId}/versions` は `{resultId,previousId,versionNo,comment}` の配列を版番号昇順で返す。初版の親と未指定コメントはnull。単独結果は空配列。プレートを初期化しない。両経路とも派生版UUIDは409。版が複数あるときのみ、`GET /preview/{uuid}/data` に表示中の `version: {rootId,resultId,versionNo}` が付く。追加プレートでも所属する版の先頭結果を指す。
- 個別UUID、印刷、ダウンロード、USB書き込みは指定した版のまま。機種切替は独立した再スライス。プレート追加は指定した版にのみ反映する。[DB移行と確定処理](storage.md#スキーマの移行)を参照。

## 親プレビューへの追加スライス

`POST /api/slices`のJSON・multipart両方で任意の`parentId`（プレビュー用の結果UUID）を指定する。ジョブIDやプレート集合UUIDではなく、親を持たないルートのプレビューUUIDを使用する。指定がなければ従来の単一プレートを作成する。

```json
{
  "fileId": "0198cdf0-b8f1-4de0-8d67-2d9e95ed019c",
  "parentId": "97662892-0469-4a22-b5d1-b3ae7d935817",
  "name": "追加パーツ",
  "options": { "layerHeight": 0.16 }
}
```

新しいモデルだけをスライスし、親の最新の3MFへ別の枚として追加する。親のG-codeは再スライス・書換えせず、モデル・設定参照・plate_N.gcode/json/md5・slice_info・関連パスを結合する。プレートUUIDは変えず、追加分は新しい結果/プレビューUUIDとなる。ジョブと結果メタデータに`parentId`を保存し、成功した追加ジョブは`plateId`と追加枚番号`plate`も返す。結果メタデータにも`plate`を保存する。`/preview/{plateId}/{resultFileId}`で追加枚を直接開ける。`/preview/{plateId}`は引き続き1枚目へ302。

外部モデルの形状IDもコンテナ全体で一意にし、component・part・共有形状の参照を揃える。Bambu Studioで開いたときに各枚の形状を維持するための結合処理であり、プレビュー用G-codeやAPIの入力・応答形式は変わらない。旧形式の親は追加時に同じ補正を受ける。保存済みコンテナの再スライス不要な修復手順は[slicer.md](slicer.md#プレートへの追加)を参照。

親のプレビューからダウンロードする3MFは追加済みの最新版になる。`GET /api/files/{resultFileId}/download`は各ジョブ完了時点の不変のスナップショット。認証付き印刷APIで`options.plate`を省略すると、結果メタデータの`plate`を使用する（番号のない既存結果は1枚目）。明示された番号を優先し、解決後の番号を印刷操作へ保存して冪等性を比較する。各プレビューの印刷はそのUUIDに対応する不変のスナップショットと枚番号を使用し、後続の追加で既存の印刷要求が変わらない。スライスから転送・印刷は実行しない。

指定UUIDに親がある場合は400 BadRequest。multipartでもファイル保存・ジョブ作成前に拒否し、次の形式でルートを返す。

```json
{
  "error": {
    "code": "parent_slice_required",
    "message": "Use the root preview UUID as parentId",
    "parentId": "97662892-0469-4a22-b5d1-b3ae7d935817"
  }
}
```

不正なUUIDは400、不存在は404、未準備・元モデル/通常G-codeなど不適切な形式は409。最大番号100の集合への追加は409 `plate_limit`。複数要求は同時スライス数1のキューで直列処理し、実行時点の最新3MFに追加する。保存成功後に集合の参照・新プレビュー・ジョブ成功をSQLiteの同一トランザクションで確定する。ツール/ストレージ/DB障害では親と既存プレビューを維持する。再起動時はqueuedを再開し、runningはfailedへ復旧して未確定成果物を削除する。

## USB外部ストレージ

UIの「印刷」は「外部ストレージ」の選択と「書き込む」に置換する。既存のprint/printer REST APIは維持し、USB操作からプリンターは呼ばない。

`GET /preview/{uuid}/external-storage`はreadyスライスの所属確認後、サーバー接続のUSBファイルシステムを返す。共有Zodスキーマは `src/domain/external-storage.ts`。応答例は `{"devices":[{"id":"<64文字の小文字hex>","name":"USB memory","size":32000000000,"mounted":false,"writable":true}]}`。OSパスや他ファイルの情報は公開しない。GETではマウントも書き込みも行わない。

`POST /preview/{uuid}/external-storage`は同一Origin、Content-Type application/json、1KiB以内の厳密な `{"storageId":"<一覧で取得したID>"}`。パス・任意ファイル名・未知キーは400。Originなし/不一致は403、CORS許可なし。UUIDをプレート集合に解決し、`group.fileId`の最新成果物全体を保存する。ダウンロードと同じ本体で、選択枚のみの抽出ではない。通常G-codeは409 `external_format_unsupported`。結果は200 `{"filename":"cube-<結果UUID>.gcode.3mf","bytes":12345}`。ファイルのfsyncとデバイス再確認後に返す。HTTP切断でも書き込みは続く場合があり、自動再送しない。

未接続/取り外しは409 `external_storage_missing`、書き込み不可は409 `external_storage_readonly`、容量不足は409 `external_storage_full`、既存ファイルは409 `external_file_exists`、同時実行は409 `external_storage_busy`。検出不可・マウント失敗・書き込み障害は503の `external_storage_unavailable` / `external_storage_mount_failed` / `external_storage_write_failed`。元オブジェクトの読込・サイズ不一致エラーは既存コードを使う。すべての失敗は成功表示せず、今回作った不完全ファイルだけを可能な限り削除する。強制終了時の残存ファイルなどは[USBの制約と運用](usb-storage.md)を参照。
