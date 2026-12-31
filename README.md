# pi_wedge

STL / STEP を Bambu Lab A1 mini・P2S 向けにスライスし、スマホや PC のブラウザで造形経路を確認できる Linux サーバーです。AI エージェントや Swagger UI からモデルを送ると、完了後に結果の UUID でプレビューを開けます。

両機種で `.gcode.3mf` のダウンロードと、サーバーに接続した USB ストレージへの書き込みができます。印刷は既定で無効です。スライスやプレビューの表示だけで印刷が始まることはありません。

| 機種    | `options.printerProfile` | 造形範囲           | Studio 経由の印刷 | LAN 直接印刷 |
| ------- | ------------------------ | ------------------ | ----------------- | ------------ |
| A1 mini | `a1-mini-0.4`（既定）    | 180 × 180 × 180 mm | 対応              | 対応         |
| P2S     | `p2s-0.4`                | 256 × 256 × 256 mm | 対応              | 非対応       |

どちらも 0.4 mm ノズル、Generic PLA、Textured PEI プレート用のプロファイルを使用します。

## サーバー構成

現行の運用例は **Ubuntu 26.04 LTS（x86_64）** です。Raspberry Pi は必須ではありません。

- **アプリ** はホスト上の Node.js 24.x で動作します。1 プロセスで REST API、Swagger UI、React の履歴・プレビュー画面、スライスキューを提供します。同時スライスは 1 件、待機は既定で最大 20 件です。
- **保存先** はデータの種類で分かれます。メタデータ・ジョブ・印刷操作は SQLite に、モデルと成果物は SeaweedFS（S3 互換）に保存します。[Compose](compose.yaml) で起動するのは SeaweedFS だけです。
- **スライス** には OrcaSlicer 2.4.2、STEP のメッシュ変換には Open CASCADE を使います。両方ともホストの CPU に対応するバイナリを直接起動します。SolidCraft などのモデリングツールからは STL / STEP を出力してください。
- **印刷** には現行環境で Bambu Studio を使い、印刷データの送信と機器の状態取得を Bambu Cloud 経由で行います。Studio を使わない構成では、導入後のスライス・保存・プレビュー・USB 書き込みと A1 mini への直接印刷が LAN 内で完結します。

## セットアップ

以下は x86_64 Linux に Node.js 24.x、npm、Docker Engine、Compose を用意し、印刷を無効にしたままスライスとプレビューを使う手順です。

### 1. アプリと保存先を準備する

リポジトリのルートで初回のみ `.env` を作成します。

```bash
npm ci
cp .env.example .env
chmod 600 .env
mkdir -p .data/seaweedfs
```

[設定例](.env.example)からコピーした `.env` の `API_TOKEN`（32 文字以上）と `S3_SECRET_KEY` をそれぞれ別のランダムな値に変更します。開発用の保存先は次のように設定します。

```dotenv
DATA_DIR=./.data/app
STORAGE_BACKEND=s3
SEAWEED_DATA_DIR=./.data/seaweedfs
```

```bash
docker compose up -d seaweedfs
```

SeaweedFS の S3 ポートはホスト内にだけ公開されます。開発時にファイルもローカルに保存する場合は `STORAGE_BACKEND=local` に設定し、SeaweedFS の起動を省略できます。ファイルは `DATA_DIR/objects` に保存されます。

### 2. スライス用ツールを準備する

[ネイティブ版の導入手順](docs/slicer.md#ネイティブ版の導入)に従って、ホスト用の OrcaSlicer と STEP 変換用 Python 環境を用意します。`.env` の設定例は次の通りです。

```dotenv
TOOLS_BACKEND=native
ORCA_BIN=/opt/orcaslicer/AppRun
TOOLS_PYTHON=/opt/pi-wedge-venv/bin/python3
```

続いて `npm run profiles:prepare` で固定バージョンの両機種のプロファイルを取得します。ツールを隔離して実行する場合は [Docker の設定](docs/slicer.md#docker-による隔離実行任意)を参照してください。

### 3. ビルドして起動する

```bash
npm run build
npm start
```

既定の待ち受けは `0.0.0.0:3000` です。**信頼する LAN 内だけに公開してください。** 履歴・プレビュー・成果物の取得、ブラウザからの再スライスや USB 書き込み、有効にした Studio 印刷にはログインが不要です。ホスト内だけで使う場合は `HOST=127.0.0.1` に設定します。

同じ LAN から `http://ホスト名.local:3000/docs` を開きます。mDNS が使えない場合は `ホスト名.local` をサーバーの LAN IP に置き換えます。サーバーの起動は `/health` で確認できます。Swagger UI の **Authorize** に `API_TOKEN` を入力し、`GET /api/ready` で SQLite とストレージの接続を確認します。

既存環境を更新するときは、旧サーバーを停止し、`DATA_DIR` とストレージをバックアップしてから起動してください。初回起動時に SQLite を v2 に移行します。既存の UUID と個別リンクは維持されます。旧アプリに戻すには移行前のバックアップが必要です。[移行手順](docs/storage.md#スキーマの移行)を参照してください。

## スライスしてプレビューを開く

1. Swagger UI または REST API の `POST /api/slices` に multipart の `file` として STL / STEP を送ります。P2S 用なら `options` に `{"printerProfile":"p2s-0.4"}` を指定します。任意の `name` が履歴の表示名になります。
2. 返されたジョブの `id` で `GET /api/slices/{jobId}` を照会します。`state` が `succeeded` になったら、`resultFileId` を使って `http://ホスト名.local:3000/preview/{resultFileId}` を開きます。
3. 造形経路、レイヤー、推定時間、フィラメント量を確認します。「プリンター」で機種を変えると、各プレートの元モデルと設定を使って全枚を再スライスし、選択していたプレートを開きます。元の結果も残ります。同じ機種の別のプリンターを選ぶと印刷先だけが変わります。
4. 「ダウンロード」で端末に保存するか、「外部ストレージ」でサーバーの USB を選んで「書き込む」を押します。既存ファイルは上書きしません。[USB の準備と権限設定](docs/usb-storage.md)を参照してください。

過去の結果は `/history` で表示名や元ファイル名から検索できます。プレビューの容量上限は 1 枚あたり展開後の G-code で既定 32 MiB（`MAX_PREVIEW_MB`）です。上限を超えた場合も成果物をダウンロードできます。

### モデルの版を管理する

修正版の STL / STEP と一緒に、`POST /api/slices` の `baseId` に派生元の先頭プレートの `resultFileId` を指定します。過去の版からも分岐できます。初版から任意の `comment`（1 行、前後の空白を除いて 1〜80 文字）を付けられます。**コメントは LAN 内で認証なしに読めます。** `baseId` を省略すると、同じモデル名でも独立した履歴になります。

`/history` には系列ごとに最後に成功した版が表示されます。行を選ぶとその時点の最新版が開きます。履歴とプレビューの「バージョン」からコメントと分岐を確認し、特定の版を開けます。版ごとにプレートを追加できます。`parentId` と `baseId`・`comment` は併用できません。[登録例と API 仕様](docs/api-design.md#スライスの版管理)を参照してください。

### 複数プレート

`POST /api/slices` の `parentId` に先頭プレートの結果 UUID を渡すと、同じ機種の別モデルを新しいプレートとして追加できます。履歴にはひとまとまりで表示され、プレビュー下部のサムネイルで切り替えられます。個別のプレートを共有する URL は `/preview/{plateUUID}/{previewUUID}` です。

ダウンロードと USB 書き込みは表示中の版に追加済みのプレート全体、プレビューからの印刷は選択中の 1 枚が対象です。[追加スライスの API 仕様](docs/api-design.md#親プレビューへの追加スライス)と[プレビュー仕様](docs/preview.md)を参照してください。

### AI エージェントとの連携

`/api/*` と `/mcp` は `Authorization: Bearer <API_TOKEN>` が必要です。OpenAPI 3.1 の仕様は `/openapi.json` から取得できます。`/mcp`（Streamable HTTP）は使い方の案内専用です。エージェントは [REST API](docs/api-design.md) でアップロードとスライスを行い、利用者にプレビュー URL を渡します。[MCP 接続手順](docs/mcp.md)を参照してください。

## 印刷を有効にする場合

[プリンターの設定手順](docs/printer.md)に従って接続先を準備し、`PRINTER_ENABLED=true` と `PRINTER_BACKEND` を設定します。

- **`studio`（実験的）** は x86_64 Linux 上の公式 Bambu Studio 2.9.2、Network Plug-in、専用 X11 セッション、クラウド状態サービスを使用します。A1 mini・P2S を合計 8 台まで登録でき、履歴とプレビューに各機器の状態を表示します。「印刷開始」でプレートと印刷先を確認し、AMS トレイまたは外部スプールを選び、「印刷」で送信します。元ファイル名に識別子を付けたジョブ名と印刷データが Bambu Cloud に送られます。停止は Studio または実機で行います。
- **`lan`** は A1 mini に FTPS / MQTT で直接接続します。ファームウェアや LAN Only / Developer Mode の設定に依存します。印刷開始のほか、転送専用 API と停止 API が使えます。

印刷 API の `accepted` は要求の受付を示します。造形完了は実機で確認してください。`unknown` の場合は自動再送しません。操作記録と実機を確認し、管理者が [resolve API](docs/api-design.md) で結果を確定します。

## 運用と開発

- 本番では `DATA_DIR` と `SEAWEED_DATA_DIR` に永続化先を設定します。同じ `DATA_DIR` を使えるのは 1 プロセスだけです。バックアップ時はアプリと SeaweedFS を停止し、設定・SQLite・ファイル本体を一緒に保存します。[ストレージ](docs/storage.md)と [systemd の設定例](deploy/pi_wedge.service)を参照してください。
- 開発時は `npm run dev` で API サーバーを起動します。API サーバーが配信する画面は `npm run build:web` で更新します。Vite の開発サーバーは `npm run dev:web` で起動できます。
- `npm run check` で型、Lint、フォーマット、Vitest、サーバーと UI のビルドを確認します。ブラウザ試験は API サーバー起動後に Chromium を準備して `npm run test:e2e` を実行します。USB と印刷操作はモックです。
- `npm run test:storage` は実際の S3 を使います。`npm run test:slice -- model.stl model.step` は実際のツールでスライスし、モデルと成果物を保存します。印刷は行いません。実行時はサーバーを停止するか、検証専用の `DATA_DIR` を指定してください。

[アーキテクチャ](docs/architecture.md) · [開発規約](AGENTS.md) · [検証記録・課題](https://github.com/hapo31/pi_wedge/issues)

アプリのコードは [MIT ライセンス](LICENSE) です。OrcaSlicer 本体やプロファイルなどの第三者成果物には、それぞれのライセンスが適用されます。
