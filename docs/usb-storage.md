# USB外部ストレージへの書き込み

プレビューの「外部ストレージ」で接続したUSBを選び、「書き込む」を押す。接続後は「更新」で一覧を読み直せる。対象はブラウザを開いた端末ではなく、pi_wedgeサーバーに接続したUSBストレージ。プリンターの接続設定は不要で、A1 mini/P2Sの `.gcode.3mf` に対応する。

保存対象は「ダウンロード」と同じプレート集合全体の最新成果物。選択中の1枚だけの抽出や再スライスは行わない。ルートに `表示名-結果UUID.gcode.3mf` を作成する。表示名はファイル名に使えない文字を置換して長さを制限する。同じ成果物の保存先に同名ファイルがある場合は409で止め、上書きしない。別の成果物は別UUIDのファイルになる。

## Linuxの準備

検出にutil-linuxの `lsblk`、未マウントUSBのマウントに `udisksctl` と稼働中のUDisks2/polkitが必要。ファイルシステムもOS側で対応させる。Debian/Raspberry Pi OSの例:

```bash
sudo apt install udisks2 policykit-1 exfatprogs
sudo systemctl enable --now udisks2
```

未マウントのUSBも一覧へ表示し、明示的な書き込みPOSTで初めて `udisksctl mount --block-device <検出済みデバイス> --no-user-interaction` を実行する。APIサーバーをrootで動かす必要はない。SSHやsystemdのユーザーでは対話認証できないため、マウント権限が必要になる。[UDisksの認可仕様](https://storaged.org/udisks/docs/udisks-polkit-actions.html)に従い、同梱のルールは `pi_wedge` ユーザーによるUSBファイルシステムのマウントだけを許可する。フォーマット・パーティション変更・システムデバイスのマウントは許可しない。

同梱systemdサービスのユーザーを利用する場合:

```bash
sudo install -m 0644 deploy/50-pi-wedge-usb.rules /etc/polkit-1/rules.d/50-pi-wedge-usb.rules
sudo install -m 0644 deploy/pi_wedge.service /etc/systemd/system/pi_wedge.service
sudo systemctl daemon-reload
sudo systemctl restart pi_wedge
```

別のサービスユーザーを利用する場合は、ルールの `subject.user` を実際のユーザーへ合わせる。USB HDD/SSDでUDisksがremovableと判定しない機器は、管理者が事前にマウントし、サービスユーザーに書き込み権限を与える。アプリはフォーマットや所有者変更を行わない。

サービスは `/media`・`/run/media` 配下のマウント先への書き込みを許可する。既に `/srv/usb` などへ固定マウントしている場合は、サービスのdrop-inで `ReadWritePaths=/srv/usb` を追加する。`ProtectHome=true` のためホーム配下のマウント先は使用しない。別ユーザーがマウントしたFAT/exFATなどに書き込めない場合は、サーバーの実行ユーザーでマウントし直すか、管理者がマウント設定を調整する。

## 境界と制約

- `ExternalStorage` 契約を `LinuxExternalStorage` が実装し、HTTPからは `ExternalStorageService` を呼ぶ。既存S3/localオブジェクトストレージを変更しない。
- USB接続の通常ディスク/パーティションで、UUIDとファイルシステムがあるものだけを検出する。システム領域（`/`・`/boot`・`/usr`・`/var`・`/home`・`/etc`）を含むUSBディスク全体、未フォーマット・暗号化・RAID/LVMは対象外。
- ブラウザに返すのは不透明なID、ラベル、容量、マウント・書き込み可否だけ。デバイスパス・マウントパス・他ファイル一覧は公開しない。クライアントからパスを受け取らない。
- 書き込み前後に再検出し、開いたマウント先のデバイス番号を照合する。ディレクトリのFD経由で保存と失敗時の削除を行い、取り外しやアンマウント後にサーバー側のマウント元ディレクトリへ誤って書き込まない。シンボリックリンクのマウント先と既存ファイルへの追従も拒否する。
- 空き容量確認、排他的ファイル作成、最大2分のストリーム処理、メタデータと実バイト数の照合、ファイルのfsync後に成功を返す。書き込みは全USBで同時に1件。通常終了時は進行中の書き込みを待つ。失敗時は今回作ったファイルだけを削除する。
- 書き込みは自動再試行しない。応答が届かない場合はUSB内のファイルを確認する。プロセス強制終了や電源断では途中のファイルが残ることがあるため、該当ファイルを確認・削除してから再度書き込む。既存ファイルの内容を推測して成功扱いしない。
- 書き込み後もマウントを保持する。取り外す前にOSでアンマウントする。USBからプリンターで扱えるかは、機種・媒体・ファイル形式に依存する。USB書き込みの成功をプリンターでの読み込み・印刷成功とは扱わない。

## 再実行可能な確認

1. `npm run check` と、APIサーバーを起動して `npm run test:e2e` を実行する。Vitestでは検出CLIをモックし、実ディレクトリで保存・上書き拒否・シンボリックリンク・不一致・途中失敗の清掃を確認する。Playwrightでは実ブラウザとモックAPIで表示・選択・更新・二重操作抑制・エラー・モバイル幅を確認する。
2. 実サーバーで `lsblk --json --bytes --tree --output PATH,TYPE,TRAN,RO,SIZE,LABEL,UUID,FSTYPE,MOUNTPOINTS,MAJ:MIN` と `udisksctl status` を確認する。サーバー実行ユーザーでUSBを認識できることを確かめる。
3. バックアップ済みのUSBを接続し、プレビューの一覧にラベル/容量が出ることを確認する。未マウントなら書き込み操作でマウントされること、選択したUSBだけに成果物が作成されることを確認する。
4. 保存ファイルとブラウザのダウンロードのサイズ・SHA-256を比較する。再度の書き込みで既存ファイルが変わらないこと、接続のない状態・書き込み不可・容量不足では成功を表示しないことを確認する。接続解除の試験はバックアップ済み媒体だけで行う。
5. OSでアンマウントした後に取り外す。プリンターでの読込確認や実印刷は別に行い、機種・ファームウェア・媒体・結果を記録する。

実施日・環境・方法・結果と未確認項目はGitHub Issueに記録し、モックAPI・実ブラウザ・実USB・実プリンターを区別する。

実装と検証の記録: [USB書き込み #23](https://github.com/hapo31/pi_wedge/issues/23)。
