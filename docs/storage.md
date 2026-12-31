# 永続化

SeaweedFS 4.48 `weed mini` をCompose単一コンテナで使用。公式[mini手順](https://github.com/seaweedfs/seaweedfs/wiki/Quick-Start-with-weed-mini)に基づきS3バケットを作成。アプリはAWS SDK S3のPut/Get/Head/DeleteをObjectStorage契約に閉じ込める。endpointはLAN/loopback、forcePathStyle=true。管理ポートはホストへ公開しない。S3は127.0.0.1:8333のみ、認証必須。

ホスト既定 `/var/lib/pi_wedge` → `/data` bind mount。開発は `.env` の `SEAWEED_DATA_DIR=./.data/seaweedfs`。DBは別途 `DATA_DIR`（本番 `/var/lib/pi_wedge/app`）。設定・DB・Seaweedディレクトリを停止して一緒にバックアップ。単一ノードなのでバックアップ必須、冗長化は初期範囲外。

File: id UUID、name、format(stl/step/gcode/gcode.3mf)、size、createdAt、sourceModelId、sliceOptions、state(staging/ready/failed)、error、estimatedSeconds、filamentGrams、filamentMillimeters。オブジェクトキーはUUIDのみ。Job/PrintOperationもUUIDで管理。元モデル参照はAPIで確認してから生成。

書込み順: DB staging→object put→DB ready。失敗はfailedにして未完成objectを削除。クラッシュ後、アップロード中のモデルはHeadとsizeを照合しreadyへ修復、なければ削除しfailed。スライス結果のstagingは保存完了済みでもfailedにして破棄する。readyの消失は取得時dependency_unavailable（欠落を黙って成功にしない）。生成結果UUIDはジョブ実行前に割当て保存し、running中断時の孤立成果物をfailedとして除去。読取/ダウンロードはstream、サイズを確認。

localバックエンドは起動時、単一プロセスの所有権を確保してから `objects` 直下の `<UUID>.<UUID>.tmp` 形式の通常ファイルだけを清掃し、その後stagingを照合する。確定UUIDのオブジェクト、無関係な名前、ディレクトリやシンボリックリンクは削除しない。同じアダプターで実行中のputも清掃対象から除外する。
SQLite WAL + busy_timeout + schema user_version。DBはJSON payloadを使用し、ID/レコード種別で索引。状態遷移はサービス層で制御。削除APIは初期スコープ外、管理者は停止・バックアップ後に整合性を確認して清掃。

検証: `npm run test:storage` write→read→delete。`--keep`でUUIDを残し、Compose stop/rm/up後`--read UUID`で同じ値が得られることを確認。実行結果と環境はGitHub Issueへ記録する。既存の証跡は[検証記録 #10](https://github.com/hapo31/pi_wedge/issues/10)を参照。

job CLIログはDATA_DIR/logsへ上限付きで保存（成功/失敗）。ログにもストレージ/プリンター資格情報を渡さない。運用時のログ保持・古いジョブ整理は管理者がバックアップ後に行う。

## スキーマの移行

1. 旧サーバーを停止する。設定、`DATA_DIR` 全体（`metadata.sqlite` と存在する WAL・SHM を含む）、使用中のオブジェクトストレージを同じ時点でバックアップする。
2. 新サーバーを起動する。サーバー所有権の確認とマイグレーションを同じ `BEGIN IMMEDIATE` で実行する。新規 DB と v1 は v2 へ移行し、v2 はそのまま開く。未知の新しいスキーマは拒否する。DDL 失敗時はロールバックする。
3. `GET /api/ready`、`/history`、既存プレビューの個別 URL で確認する。旧アプリは v2 を開けない。戻す場合は停止して移行前のバックアップ一式を復元する。復元後はバックアップ以降の操作が DB に残らないため、未確認の印刷を再送しない。

既存の JSON、UUID、オブジェクトは変更しない。移行時点では `versions` は空で、`records.base_id`・`latest_version_id` はともに NULL。初版のコメントは結果の JSON に保持する。最初の派生成功時に初版の行も作る。版の正本は `versions` で、`result_id` は先頭プレートの結果 UUID。`(kind,result_id)` は file レコードを参照する。`(root_id,previous_id)` の複合外部キーで直接の親を同じ系列に限定し、`(root_id,version_no)` の一意制約で重複採番を防ぐ。

保存後、親の再確認、採番、版の挿入、派生版の `base_id` と初版の `latest_version_id` の更新、結果の ready 化、ジョブ成功を一つのトランザクションで確定する。系列の代表は `base_id IS NULL` の ready な先頭結果。履歴は最新結果の作成日時と UUID の降順索引をたどり、`COALESCE(latest_version_id,id)` の部分一意索引で代表と照合する。履歴一覧と単独結果の解決は `versions` を読まない。[設計と検証 #26](https://github.com/hapo31/pi_wedge/issues/26)
