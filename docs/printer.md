既定ではプリンター操作を無効にする。USB書き込みはプリンター設定なしで使える。印刷を有効にする場合は LAN アダプターか Bambu Studio アダプターを選ぶ。Handy併用の調査と実機の結果は [Issue #1](https://github.com/hapo31/pi_wedge/issues/1) に記録する。

## Bambu Studioバックエンド

`PRINTER_BACKEND=studio` は公式 Bambu Studio 2.9.2（v02.09.02.62）の GUI を使う実験的なバックエンド。A1 mini または P2S 向けの 0.4 mm / 単色 Generic PLA スライスを扱う。指定プレートから形状を取り除いた一時 3MF を作り、1 枚目として読み込ませる。元プレートの G-code・同梱 MD5 はバイト単位で保持する。Studio の設定に従って転送と開始を行い、pi_wedge の LAN 印刷コマンドや FTPS は使わない。

### サーバーの準備

1. x86_64 Linux 上で公式 Studio、公式 Network Plug-in、X11 ウィンドウマネージャー、`xdotool`、`xprop`、`xwininfo`、`xwd`、`python3` を用意する。pi_wedge と Studio は同じホストとし、サービスに専用 X11 ディスプレイへのアクセスを付与する。例えば Xvfb の 1440×960×24 と Openbox を使う。ディスプレイは `-nolisten tcp` と Xauthority で保護し、操作用デスクトップとは分ける。言語は英語、倍率・テーマ・ウィンドウ寸法は固定し、自動更新や通知が出た場合は画面状態を確認する。
2. Studio でサインインし、対象機器の登録名が一意であることを確認する。通常モードでは Studio プロセスからプリンターへの LAN 通信と LAN ディスカバリーを遮断し、クラウド接続を使う。Studio 2.9.2 にはクラウド送信失敗後に条件付きで直接 LAN 開始へ切り替える処理がある。専用クラウド状態サービスにも同じ通信制限を適用する。印刷先の本体で LAN Only / Developer Mode を有効にする必要はない。[Studioの対象版の送信処理](https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/GUI/Jobs/PrintJob.cpp#L768)
3. サーバー専用ユーザーから読み取れる権限（例 `0600`）で下記のプリンター一覧を保存する。パスは一覧ファイルを基準に解決する。 `serial` は Studio アカウントに登録した本体のシリアルを指定する。旧 Studio 一覧からは `host`、`accessCode`、`caFile` を削除する。`id` と `name` には機器シリアル・IP・アクセスコードを含めない。 `id`・`name`・`profile`・登録済み供給元は対象プレビューに表示される。全機器の `name` と稼働状態は履歴とプレビューのヘッダーからもLAN内に公開される。
4. 下記の手順でプリンターと供給元ごとの画面を登録する。 `PRINTER_ENABLED=true`、`PRINTER_BACKEND=studio`、`STUDIO_PRINTERS_FILE`、`STUDIO_DISPLAY`、`STUDIO_XAUTHORITY` を設定して pi_wedge を起動する。 `STUDIO_XAUTHORITY` は絶対パス。systemd 等の既存サービスから使う場合は、指定ディスプレイのソケットと Xauthority へアクセスできる構成で起動する。

Studio サービスの通信を IP 許可リストで制限する場合、ログインと機器同期に使う接続先に加えて、クラウド印刷のストレージ宛先も許可する。Bambu が AWS S3 の `us-west-2` を使う構成では、[AWS 公式の IP 範囲 JSON](https://ip-ranges.amazonaws.com/ip-ranges.json) の `prefixes` と `ipv6_prefixes` から `service=S3` かつ `region=us-west-2` の CIDR を取得する。ストレージの DNS が返すアドレスと突き合わせ、プリンターへの直接 LAN 通信の遮断を保つ。制限下のストレージ宛て HTTPS HEAD で TLS 検証と HTTP 応答を確認する。認証なしの HTTP 403 は疎通の確認に使える。結果は実際のファイル転送・印刷受付と区別する。 [調査記録 #1](https://github.com/hapo31/pi_wedge/issues/1#issuecomment-7543574669)

```json
[
  {
    "id": "workshop-p2s",
    "name": "工房 P2S",
    "profile": "p2s-0.4",
    "serial": "PRINTERSERIAL",
    "planFile": "workshop-p2s-controls.json"
  },
  {
    "id": "workshop-mini",
    "name": "工房 A1 mini",
    "profile": "a1-mini-0.4",
    "serial": "MINISERIAL",
    "planFile": "workshop-mini-controls.json"
  }
]
```

### クラウド状態サービスの導入

Studio バックエンドは、状態・AMS・受付照合に公式 Network Plug-in のクラウド通知を使う。Linux 用の補助プロセスは Studio 2.9.2 の [NetworkAgent の関数型](https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/Utils/NetworkAgent.hpp) と [クラウド用の状態要求](https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/GUI/DeviceManager.cpp#L1382-L1406) に依存する。Studio 本体と同じ専用アカウント設定をプラグインから開く。プラグインは各ホストの公式 Studio から導入する。互換性は Studio / プラグインの更新ごとに確認する。

1. Studio ホストで C++17、nlohmann-json3-dev、systemd を用意する。以下は配置例。

   ```bash
   g++ -std=c++17 -O2 -Wall -Wextra scripts/studio-cloud.cpp -pthread -ldl -o /tmp/studio-cloud
   sudo install -m 755 /tmp/studio-cloud /opt/pi_wedge/studio-cloud
   sudo install -m 644 deploy/piw-studio-cloud.{service,socket} /etc/systemd/system/
   ```

2. ユニット例の User / Group / SocketUser は Studio と pi_wedge の専用ユーザーに合わせる。ExecStart の引数は順に Studio 設定ディレクトリ（plugins がある場所）、公式 resources/cert、専用ログ用ディレクトリ、pi_wedge と共通のプリンター一覧、Studio のリージョン設定。必要なら公式ランタイムのライブラリパスを LD_LIBRARY_PATH に指定する。サービス例は既定で全 IP 通信を遮断する。Studio のクラウド接続用の許可リストと DNS を IPAddressAllow に指定し、本体や LAN ディスカバリーへの通信が遮断されることを両サービスで確認する。
3. `sudo systemctl daemon-reload` と `sudo systemctl enable --now piw-studio-cloud.socket` を実行する。ソケットは既定で `/run/piw-studio-cloud.sock`、0600。変更時は pi_wedge の `STUDIO_CLOUD_SOCKET` と一致させる。初回読取でサービスが起動する。ログイン失効時は専用 Studio でログインし直し、状態サービスを再起動する。
4. pi_wedge の起動後に `GET /printers/status` と同じ機種のプレビューの印刷確認で、機器名・状態・トレイが Studio と一致するか確認する。状態サービス停止・クラウド切断・シリアル不一致時は本体への直接通信に切り替えない。送信前なら印刷を中止し、送信後に受付を確認できない場合は結果不明とする。

### プリンターを増設する

Studio と同じアカウントに機器を登録する。印刷先は最大8台。上記の配列に一意な id・表示名・シリアルと、その機器の profile・planFile を追加する。id は既存の操作に使われるため別の機器へ再割り当てしない。機器ごとに異なる Studio の名前が読める照合矩形を登録する。ほかの機器の画面設定をコピーして共用しない。同じ機種が複数ある場合は Studio での印刷先選択も steps に含め、初期選択が別の機器の場合を含めて下記の prepare / cancel を確認する。設定を検証後、状態サービスと pi_wedge を再起動する。追加した機器はサイドバーの「プリンター」に並ぶ。スライス済みの機種と異なる場合は再スライスが必要。同じ機種ならそのまま印刷先を変更できる。

対応機種の増設は設定だけで行える。新機種では `src/domain/printers.ts` の機種・造形寸法・AMS 構成に加え、対応する Orca のプロファイル準備、3MF の互換性、画面と実機の検証が必要。

### 印刷時のジョブ名

選択したプレートの元ファイル名（例 `ケース v1.2.stl`）を使う。スライス時の表示名を指定しても印刷名は変わらない。文字と数字、半角の空白・ピリオド・ハイフン・アンダースコア・丸括弧を残し、ほかの文字は `_` に置換する。先頭と末尾の空白・ピリオドを除き、空なら `model` とする。拡張子を含め UTF-8 で最大80バイト。長い名前は STL・STEP・STP 拡張子を残して短縮する。

- Studio では同名の再印刷を区別するため、操作 UUID の SHA-256 を Base64url にした先頭12文字を付ける。例えば `ケース v1.2.stl-AbCd1234wxyz.gcode.3mf` を開き、Studio の送信画面には `ケース v1.2.stl-AbCd1234wxyz.gcode` と表示される。[Studio のプロジェクト名](https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/GUI/Plater.cpp#L19602-L19622)と[送信処理](https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/GUI/Jobs/PrintJob.cpp#L185-L246)を参照。元ファイル名は Bambu Cloud に送られる。Handy や本体での省略・拡張子の表示はクライアントに依存する。
- LAN では MQTT の `project_file` コマンドの `subtask_name` に識別子なしのファイル名を設定する。FTPS のパスは結果 UUID、ACK の照合は従来どおり `sequence_id` を使う。MQTT の診断ログから `subtask_name` は除外する。

### Studio画面の登録と読み込み確認

Studio の公開 CLI はファイル読込・スライス・書き出しを扱うため、印刷ダイアログは専用 X11 セッションから操作する。画面登録は同じログイン、言語、倍率、解像度、テーマ、プリンター、AMS 構成で採取する。[公式CLI](https://github.com/bambulab/BambuStudio/wiki/Command-Line-Usage)

1. 保存済みの単色PLA 3MF に対して `python3 scripts/append-plate.py --studio-plate INPUT OUTPUT PLATE 209715200` を実行する。 `OUTPUT` は空の専用ディレクトリ内に上記形式の名前で作成する。日本語などを含む場合は GTK のファイル名補完を使うので、ほかの項目を置かない。Studio で開き、再スライスせず選択プレートの層数・時間・材料が表示されることを確認する。
2. Studio の **Print plate** から **Send print job** を開き、プリンター、供給元、ベッドレベリング有効、他のキャリブレーションとタイムラプス無効を確認する。登録中は **Send** を押さない。印刷ジョブをキューに追加するUIや、プリンターのストレージへ保存するUIは使わない。
3. 各クリックの直前状態を採取する。ドライバーはウィンドウタイトル、寸法、指定矩形の RGB ピクセルを照合する。採取時はマウスポインターを対象領域から外す。矩形はウィンドウ左上を原点とし、対象ボタンを含む部分を選ぶ。変動するサムネイル、推定時間、ジョブ名、時計は避ける。

```bash
export STUDIO_DRIVER_DISPLAY=:90
export STUDIO_DRIVER_XAUTHORITY=/path/to/studio.Xauthority
python3 scripts/studio-print.py fingerprint X Y 幅 高さ
```

画面登録 JSON のルートは供給元をキーにしたオブジェクト。キーは外部スプールの `external` または押す AMS トレイのゼロ始まり番号（`4 * unit + tray`、A1 mini は 0–3、P2S の標準 AMS は最大 0–15）。各キーの値には次を設定する。

| フィールド | 内容                                                                                                                                                |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open`     | 2段階のファイル読込操作。最初は `title: "$project"` で File を開き、次に `popup: true` のメニューで Open Project を選ぶ                             |
| `steps`    | ファイル読込後のクリック順。最初の `title` は `$job` とし、Print plate ボタンを登録する。続けて必要に応じプリンターと該当トレイの選択操作を登録する |
| `submit`   | 最後の `Send print job` ウィンドウ。選択プリンター名、割当済み供給元、各オプションの状態、有効な Send ボタンを含めて4個以上の照合矩形を登録する     |

`open`・`steps` の各項目と `submit` は `title`・`size`・`anchors`・`point` を持つ。 `size` は `[幅, 高さ]`、`anchors` は `fingerprint` の出力の `anchor` だけを並べた配列、`point` は照合矩形内の `[x, y]`。Studio の状態によって選択ボタンや割当結果の表示が変わるときは、誤った印刷先や供給元で同じ照合結果にならない領域を選ぶ。読込直後のタイトルは識別子と `.gcode` を含むジョブ名全体で照合する。 GTK ポップアップの照合は `xwininfo -root -tree` でポップアップのウィンドウIDを確認して、`fingerprint --popup WINDOW X Y 幅 高さ` を使う。 ポップアップの寸法が複数になる場合は、全寸法で同じ照合矩形が使えることを確認し、`alternateSizes` に追加の寸法を登録できる。

4. Studio をメイン画面に戻してから `python3 scripts/studio-print.py prepare PLAN SUPPLY OUTPUT` を実行する。`prepared` が出たら、選んだ機器・材料・設定が画面に表示されることを確認して `python3 scripts/studio-print.py cancel PLAN SUPPLY OUTPUT` で閉じる。いずれも印刷を開始しない。画面登録・Studio/Plug-in 更新・AMS 構成変更のたびにこの確認を行う。
5. 実機試験は、ベッドが空であること、対象機器、ノズル、スライス済み枚、外部スプール/AMSトレイを確認し、明示的な指示を受けたときに1回だけプレビューの印刷ボタンから行う。Studio・Handy・本体で元ファイル名と識別子の表示を比較し、実機が選択した供給元、受付、開始、終了を記録する。確認結果は [Issue #1](https://github.com/hapo31/pi_wedge/issues/1) に残す。

### AMS の初期割り当てと位置ずれ

`steps` が「Print plate → 材料欄 → AMS ポップアップ」の3段階の場合、各 AMS 供給元に次のような `amsDialog` を追加できる。指定のない供給元では従来の固定矩形を照合する。

```json
{ "amsDialog": { "printerAnchor": 0, "slotAnchor": 1, "offsets": [[6, 12]] } }
```

- `printerAnchor` と `slotAnchor` は `submit.anchors` 内のプリンター名と割り当て済み材料欄のインデックス（0始まり）。材料欄にはスロット表記と選択操作の全矩形を含める。各供給元の `submit` は材料欄のハッシュだけを変え、`amsDialog` を共通にする。
- `offsets` は通常配置からの縦位置の差を [プリンター欄, 材料欄] の順にピクセルで登録する（上下32px以内、最大3組）。通常配置は自動で含む。実際に確認した組だけを登録する。上の例は [Studio 2.9.2 の P2S 画面](https://github.com/hapo31/pi_wedge/issues/1#issuecomment-7650340088) に対応する。
- 選択前は全登録スロットの送信画面と照合し、全矩形が一致する配置とスロットが一意のときだけ材料欄のクリック位置を補正する。選択後と送信直前は通常配置で指定スロットを含む全矩形の一致が必要。Send の位置は補正しない。
- Studio 2.9.2 の 700×660 画面で Timelapse の矩形が `[249, 482, 97, 34]` の場合、通常の Off とグレー表示の Off を同じ設定として扱う。登録画像と実画面の両方がこの2種類のいずれかと完全一致することが条件。ほかの設定欄には適用しない。
- AMS 選択前に Send が既知のホバー表示になっている場合は、ほかの全矩形を照合してから、登録済みの Send と Print plate の位置に順にポインターを移動する。移動中はクリックせず、同じジョブ・配置・スロットで通常表示の全矩形が一致することを再確認する。選択結果の確認と送信直前にはホバー表示を許可しない。

### 連続した要求と未送信画面の復旧

次の要求で前の Send print job がまだ表示されている場合、同一 PID の登録済みメイン画面に戻るのを最大6秒待つ。前の要求の画面にはキー入力もクリックもしない。

AMS の設定欄が一致しない場合は選択・送信を止める。今回開いた未送信画面に限り、同じ PID・プロジェクト・ジョブ名・ダイアログを確認し、登録済みのプリンター欄・材料欄・Send（通常または既知のホバー）の組が一意に一致し、ポップアップがなければ Escape で閉じる。準備中の失敗ではメイン画面への復帰を確認してから1回だけ開き直す。再度失敗した場合も同じ条件で閉じる。送信後の自動再送は行わない。

機種を切り替える検証では、各機種の保存済み 3MF を使い、上記の `prepare` と `cancel` を交互に実行する。毎回ジョブ名、機器、トレイ、各設定、キャンセル後のメイン画面への復帰を確認する。印刷せずホバーを再現するには、専用画面で `prepare` 後に Send にポインターを重ねた状態で `cancel` し、次の `prepare` を確認する。実機の受付確認は別途行う。

`studio_preparation_failed` のログで失敗箇所を確認できる。起動画面は `main`、ファイル読込は `file`、Print plate は `plate`、印刷画面の表示は `dialog`、初期割り当ては `ams`、候補選択は `popup`、選択結果は `verify`。画面が残った場合は、未送信であることと識別子を含むジョブ名を確認してから手動で閉じる。

### 送信時の確認

Studio モードでは登録した供給元のみが選べる。選択した機器から通信前に AMS の装填・材料・色を取得し、送信直前に再確認する。単色 PLA、標準 AMS・AMS Lite と外部スプールを対象とし、AMS HT・多色・専用オプションの変更・停止 API・転送専用 API は対象外。印刷停止は Studio または実機から行う。

開始操作は SQLite の操作 UUID で直列化する。同じ機器から開始済みの状態を得て、`subtask_name` または `gcode_file` が識別子を含むジョブ名と完全一致した場合に `accepted` とする。比較時はディレクトリと末尾の `.gcode`・`.3mf`・`.gcode.3mf` を除く。GUI の送信表示だけの場合や通信断で照合できない場合は `unknown` とし、再送しない。 `unknown` は管理者が実機を確認して解決する。公式 Plug-in 内部の再試行と通常モードでの実機開始・受付照合は検証記録を参照する。

## Handyとの併用とBambu Connect

[公式LANモード説明](https://wiki.bambulab.com/en/knowledge-sharing/enable-lan-mode)では、LAN Onlyを有効にするとBambu Handyと印刷履歴が利用できない。[Developer Mode](https://wiki.bambulab.com/en/software/third-party-integration)もクラウドへ接続できない。LAN内でpi_wedgeを使うことと、プリンターのLAN Only設定は別である。Handyを維持する構成ではLAN Only / Developer ModeをOFFにし、クラウドへの接続とアカウントの紐付けを維持する。

[Bambu Connectの公開仕様](https://wiki.bambulab.com/en/software/bambu-connect)はWindows 10以降のx86_64、macOS 13以降のarm64 / x86_64に対応し、Linuxは開発中。PiのLinux ARM64で動かす公式配布は掲載されていない。Connectへクラウドアカウントでログインすると紐付いたプリンターを選択できるが、当環境のA1 miniでHandyとの同時利用は未検証。

公開URLは `bambu-connect://import-file` に `path`・`name`（各値をencodeURIComponentでエンコード）と `version=1.0.0` を渡す。`path`はConnectが動くPC内の絶対ファイルパスであり、PiのパスやダウンロードURLではない。公開仕様には印刷先・AMS・プレートの自動指定、即時印刷、受付通知の契約がない。Connectの起動やファイル読み込みを、印刷APIの`accepted`として扱わない。

既存機能でConnectへ手動で渡す手順は以下のとおり。この手順はPC上の最終操作を必要とし、プレビューだけでの印刷開始は未対応。

1. Windows/Macへ公式Connectを導入し、Handyと同じアカウントへログインする。LAN OnlyをOFFにしたA1 miniが双方に表示されることを確認する。
2. 同じPCのブラウザでプレビューを開き、「ダウンロード」で `.gcode.3mf` を保存する。複数プレートでは集合全体がダウンロードされる。
3. Connectへファイルを読み込み、プレビューで確認したプレート、A1 mini、プレート種類、フィラメントと供給元を選び直す。pi_wedgeからConnectへAMS設定は引き継がれない。読み込み互換性は未検証のため、形状・枚数・設定が一致するまで送信しない。
4. ベッドと材料を確認した本人がConnectのSendで印刷を開始する。Connectの受付、実機開始、Handyでの状態表示を別々に確認する。

スマホのブラウザからPCのConnectを直接起動することはできない。PC中継を追加する場合は受け渡し用の永続状態と重複防止が必要で、印刷受付とは分離する。PiとスマホのみでHandyを維持して開始する公式の公開経路は確認できていない。Local ServerのHTTP API / SDKはConnectとは別製品で、Handy併用・A1 mini対応・利用条件・ARM64対応の確認が必要。検証対象と残項目は[Issue #1](https://github.com/hapo31/pi_wedge/issues/1)を参照。

## LANアダプター

FTPS（implicit TLS :990）で.gcode.3mfを転送、MQTT TLS :8883 / device/{serial}/requestにproject_fileをpublish、device/{serial}/reportで応答を読む。ユーザーbblp、アクセスコードとIP/serialはenv、ログに出さない。basic-ftp/mqttはJavaScript実装でARM64追加バイナリ不要。

これは公式安定APIではない。[ha-bambulabの通信実装](https://github.com/greghesp/ha-bambulab/tree/main/custom_components/bambu_lab/pybambu)を互換性の参考とする。[Bambu公式方針](https://blog.bambulab.com/updates-and-third-party-integration-with-bambu-connect/)はLAN Only / Developer Modeを説明。ファームウェアによって第三者コマンドが拒否され得る。導入先のA1 miniで許可方式・パス・ACKを確認する。

Printer.uploadとPrinter.startPrintは独立、PrinterServiceはUUIDのready成果物だけを許可。通常G-codeは初期の物理印刷対象にしない。.gcode.3mfのplate_1を使用。開始時FTPS転送して最新の存在を確認（過去の転送記録だけを信用しない）。SD/cacheのURLは検証項目。

PRINTER_ENABLED=falseが既定。enabled時host/serial/access codeが必須。`PRINTER_CA_FILE`にはBambu Studio公式の`resources/cert/printer.cer`など、BBL CAバンドルを指定する。プリンター証明書のCNが設定したserialと一致することも検証する。隔離LANで検証する場合のみPRINTER_INSECURE_TLS=trueを明示。タイムアウトと接続エラーは秘密を含まないエラーコードに変換。

LANバックエンドのブラウザ印刷REST APIは互換性のため維持する。画面からの印刷はStudioモードで提供する。AI/管理用の印刷APIはBearer + Idempotency-Key必須。LANのブラウザ印刷はトークン入力不要で、同一Origin・確認ダイアログ・Idempotency-Key必須。どちらも同じPrinterServiceを使用する。pendingをDBへ保存してから転送/送信、sequence_id対応のACKでaccepted。publish後のタイムアウト/切断はunknownにし自動再送しない。acceptedは造形完了ではない。同じキーの再呼出しは保存した結果、内容変更は409。1台の制御は直列/同時操作拒否。plate/bed leveling/AMS mappingをPrintOptionsに用意、未対応の多色スライスは保証しない。

## 実機検証（未実施なら未検証と表示）

印刷・停止の実行には、その時点の明示指示を受ける。

1. 型番/firmware/serial/IP、LAN Only/Developer Mode、SDカード、TLS証明書を記録。A1 miniのアクセスコードでFTPS一覧とMQTT接続を確認。
2. 20mm cubeをStudioで確認し、upload APIだけを実行。プリンター側にUUID.gcode.3mfが同じサイズで存在し、機構が動かないことを確認。
3. ベッドを空にして材料/プレートを確認し、明示的print APIを一度実行。ftp:///UUID.gcode.3mf、Metadata/plate_1.gcode、sequence_id ACK、実際の開始を記録。形式/パスが不一致ならアダプターのみ調整する。
4. 同一キー再送で2回目の開始がないこと、別内容409、通信断時unknown、再起動後も同一キーで再送しないことを確認。
5. bedLeveling、外部スプール/AMS各選択スロット、複数プレートの選択は、一度に1条件だけ変更して都度1回の明示印刷で確認する。指定した設定と実際の供給元・印刷された枚を記録する。mockの成功を実機の成功と記載しない。
6. 造形完了まで確認し、モデルの予定寸法と実測X/Y/Z、反り・層ずれ・ベッドへの接着の状態を記録する。受付ACK・RUNNING・造形完了・品質を別々に評価する。
7. Bambu Studioの版を記録し、複製した単一/複数プレートの成果物をGUIで読み込む。各枚の異なる形状・寸法・設定を確認し、別名で再編集保存して再読込する。元の成果物を変更せず、この読込確認ではプリンターへ転送しない。

結果不明の操作が残る場合は新しいキーの印刷も409で止める。実機画面・ベッドを確認した後のみ `POST /api/printer/operations/{operationId}/resolve` に `outcome`（accepted/failed）と `inspectionNote` を送信して解決する。このAPI自体は機器を動かさない。

## MQTT診断ログ

印刷操作中のMQTT要求・応答はJSONで標準出力へ記録する。`printer_mqtt_request` / `printer_mqtt_response` / `printer_mqtt_published` / `printer_mqtt_exchange_completed` / `printer_mqtt_exchange_failed` を操作UUID・要求sequence_id・時刻・経過時間で照合する。publishedはブローカーへの送信完了であり、プリンターの受付ACKではない。

応答ログは照合されなかったものも含め、command・sequence_id・result・reason・err_code・gcode_state・print_errorなどの許可フィールドに限定する。1回の交換で先頭32応答と照合できた応答を記録し、終了ログには応答総数を残す。文字列は256文字まで、受信は64KiBまで。接続資格情報・deviceトピック・全テレメトリ・任意のネストを記録せず、設定済みの秘密とURL認証情報を伏せる。

印刷ACKは同一sequence_idで照合する。commandがある場合はproject_fileに一致させ、省略されている場合はresultまたは数値err_codeを持つ応答だけを対象にする。resultは大文字小文字を区別せず、非ゼロerr_codeは拒否として扱う。単なる状態通知を受付ACKにはしない。

LANアクセスコードによる接続認証とコマンドの署名認証は別である。[通信ライブラリ作者のエラー表](https://github.com/Aptimex/bambu-mqtt-generator/blob/main/README.md)はerr_code `84033543`を署名不足として説明する。拒否時はLAN Only / Developer Modeと対象ファームウェアの許可方式を確認し、署名を回避する実装は行わない。実機試行・Developer Mode前後の結果は[検証記録 #10](https://github.com/hapo31/pi_wedge/issues/10#developer-mode有効後の受付成功と停止2026-10-14)を参照。

## 停止API

`POST /api/printer/stop`へBearer・Idempotency-Key(UUID)・JSON `{}`を送る。PrinterServiceが停止操作をSQLiteのstopOperationレコードへpendingで登録し、Printer.stopPrintを呼ぶ。アダプターはFTPS転送やidle判定をせず、購読後に固定のprint.stop / param空文字を一度publishする。開始と同じTLS・ACK照合・ログ・タイムアウト処理を使う。

停止操作はaction stop、状態pending/accepted/failed/unknown。acceptedは要求受付であり、終了動作や機構の停止完了は別途実機で確認する。キーを再使用しても送信せず、既存結果を返す。開始用キーの再利用は409。GET `/api/printer/operations/{operationId}`で照会し、unknownは実機を確認した管理者が既存resolve APIで解決する。停止操作のfailed解決は「停止要求が受付されなかった」、accepted解決は「停止が受付された」の確認を表す。

結果不明の開始が残っていても停止は要求できるが、通信中の同時操作は409。停止後も開始の不確定履歴は残す。結果不明の停止は新しいキーで再送せず、新規開始も止める。再起動時のpending停止はunknownへ復旧し、再送しない。停止REST API経由の実機キャンセルは未検証。実機の停止ACKは診断用の直接MQTTによるもので、[検証記録 #10](https://github.com/hapo31/pi_wedge/issues/10)で区別する。

## AMS Liteの状態と供給元

Printer.readStatusはMQTT pushallのみを送信し、AMS Lite 0番ユニットのスロット0〜3を正規化する。tray_exist_bitsから装填、tray_typeから材料、tray_colorからRGB色、tray_nowから使用中スロット/外部スプールを取得する。不明値はnull。readStatusの共有・5秒キャッシュはPrinterServiceに置き、印刷のAMS確認は新しい状態を要求する。公開APIは機器識別子・RFID・生テレメトリを返さない。

LANアダプターのAPI amsMappingは0〜3。StudioのA1 miniプレビューはスロット1〜4、P2SはA1〜D4表記。同一の単色スライスに使う供給元だけを選び、スライス済み材料/温度・AMS登録情報は変更しない。空/不明スロット・既知のPLA以外の材料は開始前に拒否する。供給設定と操作キーはブラウザにも送信前から保存し、結果不明時に変更して新しい要求を作らない。AMS供給UIからの実印刷・品質・供給切替は未検証。実機読取と残る受入れ確認は[検証記録 #10](https://github.com/hapo31/pi_wedge/issues/10)へ記録する。

USBへの書き込み手順と実USBの確認は[USB外部ストレージ](usb-storage.md)を参照。USBへの保存成功と、プリンターによる読み込み・実印刷の結果は別に確認する。
