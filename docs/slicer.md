# スライサー・STEP

## 対象ツールとCLI

OrcaSlicer v2.4.2の[公式リリース](https://github.com/OrcaSlicer/OrcaSlicer/releases/tag/v2.4.2)にあるLinux Ubuntu2404 AppImage（x86_64 / aarch64）を使用する。展開後AppRunをORCA_BINに指定。GUI依存が初期化される可能性があるため必要時ORCA_XVFB=trueでxvfb-runを使用。管理者が配布物のチェックサム/出所を確認する。
[CLI公式仕様](https://github.com/OrcaSlicer/OrcaSlicer/wiki/cli_misc)では--load-settingsは機械/工程JSONのセミコロン区切り、--load-filamentsは材料JSON。[CLIアクション](https://www.orcaslicer.com/wiki/cli/cli_actions)に--sliceと--export-3mfがある。[v2.4.2実装](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.4.2/src/OrcaSlicer.cpp)を参照し、--slice 1 --outputdir DIR --export-3mf result.gcode.3mf MODELで単一プレートを出力する。成果物にはMetadata/plate_1.gcodeが必要。拡張子だけで印刷可能とみなさない。

`Slicer.slice(ModelFile, SliceOptions):Promise<SliceResult>` は入力ローカルパス、出力パス/形式/統計を返す。OrcaAdapterの内側でプロフィール、spawn、ログ、出力検証を実行。1ジョブ1一時ディレクトリ、上限付きstdout/stderr、プロセスグループkillのタイムアウト、finally清掃。APIは任意CLI引数を渡さない。

## Bambu Studio向けの設定表記

スライス後（追加プレートは結合後）、保存前に固定の`scripts/append-plate.py --bambu-settings`で`Metadata/project_settings.config`の既知の3値だけを変換する。`ensure_vertical_shell_thickness`の`ensure_all`は`enabled`へ、`ironing_pattern`と`support_ironing_pattern`の`rectilinear`は`zig-zag`へ変換する。[Orca v2.4.2](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.4.2/src/libslic3r/PrintConfig.cpp)と[Bambu Studioの設定定義](https://github.com/bambulab/BambuStudio/blob/56a57d00a591360cf41bf21383915ee5bf357be5/src/libslic3r/PrintConfig.cpp)の表記差による置換警告に対応する。その他の値や未知の値は保持する。

Orcaへ渡すプロファイルとスライス処理は変更しない。3MF内のG-code（設定コメントを含む）、md5、モデル、プレート情報もバイト列を保持する。変換は既存CommandRunnerの制限内で行い、ZIPをファイルシステムへ展開せず、大きいエントリーはストリームでコピーする。再読込後の再スライスはBambu Studioの処理となるため、Orcaと同一の経路を保証しない。

既に保存したUUIDの成果物は変更しない。新しい成果物は再スライスして取得する。既存のダウンロードを変換する場合は、別ファイルを出力先にして`python3 scripts/append-plate.py --bambu-settings INPUT.gcode.3mf OUTPUT.gcode.3mf 209715200`を実行する（上限200MiB）。Bambu Studioで開き、上記3項目の警告が出ず、機種・プレート数・推定時間が保たれることを確認する。実GUIでの結果と自動試験の結果は区別してIssueに記録する。

## デフォルトプロファイル

`printerProfile`で`a1-mini-0.4`（180×180×180mm、既定）と`p2s-0.4`（256×256×256mm、255mmモデルを含む）を選択する。いずれも0.4mmノズル + generic-pla、0.20mm/15%/support=false、Textured PEI。`npm run profiles:prepare` は固定v2.4.2のBBL公式JSONから継承を再帰解決して管理者ローカルprofiles/generatedに保存。A1 miniはルート、P2Sは`p2s-0.4/`サブディレクトリへそれぞれ機械・工程・材料JSONを保存する。P2Sは[固定v2.4.2の専用プロファイル](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.4.2/resources/profiles/BBL/machine/Bambu%20Lab%20P2S%200.4%20nozzle.json)を使用し、A1 miniのG-codeを拡大流用しない。生成物はGit外、出所とhashをmanifest保存。完全な継承解決が必要で、子JSONだけを--load-settingsへ渡さない。導入時のみネット接続、運用中はローカル。未準備ならジョブは明確にfailed（偽のスライスで成功させない）。PLA/ノズル/プレートは実機と一致させる。代替はOrca GUIから完全なpresetを書き出して配置する。

## STEP変換

ModelConverterが独立プロセスで[Open CASCADE の Python バインディング](https://pypi.org/project/cadquery-ocp-novtk/8.0.1.1.0/)を呼び出す。SolidCraft などで出力した STEP は `STEPControl_Reader` で全ルートを読み込み、mm 単位で複数ソリッドの配置を保持する。無効な形状、ソリッドがない形状、選択機種の造形範囲を超える寸法は拒否する。[BRepMesh_IncrementalMesh](https://dev.opencascade.org/doc/refman/html/class_b_rep_mesh___incremental_mesh.html) には `mesh.linearDeflection`（絶対値、既定 0.1 mm）と `mesh.angularDeflection`（既定 0.5 rad）を指定する。バイナリ STL の三角形数は 1〜100 万。STL 入力は変換を省略する。

## 実環境での試験

1. OS・CPU・Orca・OCPの版、glibc、RAMを記録、AppRun --help（必要時Xvfb）を確認。
2. プロファイル準備、20mm cube STLをAPIへ投入、queued→running→succeeded、ZIP内plate_1.gcode、統計を確認。
3. mm STEP/inch STEP/2-solid STEPでSTL寸法20mm、配置保持、shapeエラーを確認。
4. G-codeをOrca/Bambu Studioで再読込しA1 mini/0.4/PLA/180mmプレートを確認。A1 miniで180mm超、P2Sで256mm超のモデルが拒否され、P2Sで255mmモデルがスライスできることを確認。`npm run test:slice -- --printer=p2s-0.4 MODEL`でP2Sを指定できる（印刷しない）。
5. 最大サイズでRSS/所要時間、タイムアウト後プロセス消失、一時領域清掃を確認。実機印刷はprinter.mdの別手順。
   期待結果を満たすまで実スライス検証済みと表示しない。

## ネイティブ版の導入

Ubuntu 26.04 x86_64 または Debian 13 ARM64 向け。公式 AppImage は GLIBC 2.38 以上と GLIBCXX_3.4.32 を必要とする。Debian 12 では下記の隔離実行を使える。ホストの glibc を個別に置換しない。

新規導入の例。既存環境では新しいディレクトリに配置し、`.env` のパスを更新する。Python は 3.11〜3.14 を使う。

```bash
set -eu
case "$(uname -m)" in
  x86_64) suffix=''; hash=d12fb8c8eac1aecd2dfb6377acd48f994f8fa439ed5292fa532dd82880f029fd; mspack=libmspack0t64 ;;
  aarch64) suffix=_aarch64; hash=e1a07275a25f176626c55a5df39e91bc4476d8c28ee4a3192ff758e29dd5c3ba; mspack=libmspack0 ;;
  *) exit 1 ;;
esac
sudo apt-get update
sudo apt-get install curl libopengl0 libglu1-mesa libgtk-3-0t64 libwebkit2gtk-4.1-0 "$mspack" libsecret-1-0 python3-venv
(
  cd "$(mktemp -d)"
  curl -fL -o orca.AppImage "https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v2.4.2/OrcaSlicer_Linux_AppImage_Ubuntu2404${suffix}_V2.4.2.AppImage"
  echo "$hash  orca.AppImage" | sha256sum -c -
  chmod +x orca.AppImage
  ./orca.AppImage --appimage-extract
  sudo mv -T squashfs-root /opt/orcaslicer
  /opt/orcaslicer/AppRun --help
  rm -f orca.AppImage result.json
)
sudo python3 -m venv /opt/pi-wedge-venv
sudo /opt/pi-wedge-venv/bin/python3 -m pip install --only-binary=:all: cadquery-ocp-novtk==8.0.1.1.0
```

`.env` の `TOOLS_BACKEND=native`、`ORCA_BIN=/opt/orcaslicer/AppRun`、`TOOLS_PYTHON=/opt/pi-wedge-venv/bin/python3` を確認する。Python はプレート結合と設定変換にも使う。画面の初期化が必要なら `xvfb xauth` を追加し `ORCA_XVFB=true` にする。プロファイルの配布時は manifest の出所と上流ライセンスを確認する。

## Docker による隔離実行（任意）

`docker build -t pi-wedge-tools:2.4.2-ocp - < deploy/Dockerfile.tools` でホストと同じアーキテクチャ（amd64 / arm64）のイメージを用意する。`.env.example` のツールパスを使い、`TOOLS_BACKEND=docker` と `TOOLS_IMAGE=pi-wedge-tools:2.4.2-ocp` を指定する。アプリの実行ユーザーには Docker 操作権限が必要。Docker ソケットを API へ公開しない。

DockerCommandRunnerがジョブ領域・プロファイル・固定の変換スクリプトだけをマウントし、ネットワーク無効・image pull無効で実行する（イメージは事前ビルド必須）。S3/プリンター/API資格情報をツールへ渡さない。CLI timeout後にコンテナを強制削除し、起動時はDATA_DIRラベルの残存コンテナを回収する。コンテナ回収に失敗した場合は依存復旧失敗として受付を止める。4GiB/3CPU/256PID上限はDockerに指定する。導入先ホストでcgroupと実際の上限動作を確認する。

## 実行中の作業領域上限（任意設定）

既定の `DATA_DIR/tmp` は通常のディスク領域で、成果物のサイズ検査とタイムアウトだけでは中間ファイルの合計容量を制限しない。容量を制限する場合は、管理者がアプリ専用の[tmpfs](https://docs.kernel.org/filesystems/tmpfs.html)を用意し、`TOOLS_WORKSPACE_DIR` にそのマウントポイントの絶対パス、`TOOLS_WORKSPACE_MAX_MB` に許容する最大容量（既定1024MiB、範囲1〜4096MiB）を設定する。ディレクトリ未設定なら従来の動作になる。アプリがmountやsudoを実行することはない。

例として、サービスを停止した状態で `/var/lib/pi_wedge-work` を作成し、`/etc/fstab` に次を設定する。`<UID>` と `<GID>` は `id -u pi_wedge` / `id -g pi_wedge` の数値へ置き換える。

```fstab
tmpfs /var/lib/pi_wedge-work tmpfs rw,nosuid,nodev,size=1G,nr_inodes=65536,uid=<UID>,gid=<GID>,mode=0700 0 0
```

`sudo mount /var/lib/pi_wedge-work` 後に `findmnt /var/lib/pi_wedge-work` と `df -B1 /var/lib/pi_wedge-work` でtmpfsと総容量を確認し、`.env` に以下を設定する。パスは `DATA_DIR` / `PROFILE_DIR` と親子関係を持たない専用マウントにする。

```dotenv
TOOLS_WORKSPACE_DIR=/var/lib/pi_wedge-work
TOOLS_WORKSPACE_MAX_MB=1024
```

同梱systemdサービスではdrop-inの `[Unit]` に `RequiresMountsFor=/var/lib/pi_wedge-work`、`[Service]` に `ReadWritePaths=/var/lib/pi_wedge-work` を追加し、daemon-reload後に起動する。root所有の通常ディレクトリを同じパスへ残しておけば、未マウント時にサービスユーザーがそこへ書き込むことも防げる。

起動時にtmpfsの種別・総容量・独立したマウントポイント・パスの分離を検査し、失敗した場合はデータAPIを無効にする。ジョブ作成とCLI実行の直前、清掃・復旧時も再検査し、マウントの消失や置換を検出した場合は通常ディスクへ切り替えず失敗にする。起動中に管理者がマウントを変更しないこと。実行中の強制アンマウントとの競合までをアプリで保証するものではない。復旧時はマウント直下のアプリ所有サブディレクトリだけを清掃し、マウントや他のファイルは残す。

native/docker ともに HOME、TMPDIR、TMP、TEMP、XDG_CACHE_HOME、XDG_CONFIG_HOME、XDG_RUNTIME_DIR はジョブ専用のディレクトリを使う。tmpfs 設定時は入力・変換・スライス・結合を含めて同じマウント上で処理する。容量上限はカーネルが書込み時に適用し、超過時はENOSPCなどでコマンド/ジョブが失敗する。出力サイズ検査・タイムアウト・finally清掃も維持する。

この設定のDocker実行では、追加でrootファイルシステムをread-onlyにし、ホストと同じUID/GIDで実行する。プロファイルと固定スクリプトはread-onlyのまま、`/tmp` も同じ作業tmpfsへbindする。daemon側のログは `--log-driver none` で保存せず、アプリがattach経由のstdout/stderrを既存のバイト上限で取得する。Dockerの `/dev/shm` などの別領域はこの合計に含まず、各領域に別の容量上限がある。コンテナのメモリ上限にはホストのmemory cgroup対応と有効化が必要であり、非対応ならDockerが指定を無視するため導入時に実効性を確認する（[Docker実行オプション](https://docs.docker.com/engine/containers/run/)）。nativeはプロセスのファイルアクセスを隔離しないため、環境設定を無視して他のパスへ書くツールの動作までは制限しない。

tmpfsはRAMと、設定されていればswapを使う。Pi 8GBではツール本体・Node・OS・他サービスの使用量を含めて容量を決める。作業領域が満杯になる前のメモリ不足を防ぐ保証ではない。実Orca/OCPの必要容量や制限モードでの互換性は導入先で小さいSTL/STEPと追加プレートを使って確認し、結果は[Issue #20](https://github.com/hapo31/pi_wedge/issues/20)へ記録する。

## プレートへの追加

`Slicer.slice`は任意の内部`ParentPlateInput`（ジョブ領域の親3MFパスと次の枚番号）を受け取れる。新しいSTL/変換済みSTEPを通常通り1枚だけOrcaでスライスした後、Orcaアダプター内から固定の`scripts/append-plate.py`を実行して結合する。Python標準ライブラリのみを使用し、native/dockerとも既存のCommandRunnerのタイムアウト・上限ログ・秘密を除いた環境を使う。Dockerでは固定スクリプトを読取専用でマウントする。

結合は[Orca v2.4.2の3MF実装](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.4.2/src/libslic3r/Format/bbs_3mf.cpp)と[プレート座標実装](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.4.2/src/slic3r/GUI/PartPlate.cpp)に合わせ、既存G-code/md5は変更しない。モデルのオブジェクトIDと外部モデルパスを重複なく付け替え、model_settings/slice_info/filament_sequence/relationshipsを更新する。選択機種のベッド寸法（180mm / 256mm）・1.2倍間隔・平方根切上げの列数でモデル配置を更新する。印刷用G-codeの座標は変えない。異なる機種のプレート結合は409で拒否する。既存設定は保持し、新規枚は今回のスライス設定で生成済みのG-codeを使う。

Bambu Studio/Orcaの共有形状キャッシュは外部モデルのパスを含めず数値IDだけをキーにする。そのため、親を含む全外部`.model`の形状IDをコンテナ全体で一意に振り直し、componentのobjectid/UUID、形状UUID、model_settingsのpart IDとmesh_sharedを同時に更新する。以前の結合処理で作った親も追加時に補正する。形状XMLはストリームで走査し、オブジェクトの開始タグだけを書き換える。頂点・三角形のバイト列は保持し、8MiBを超える形状もメモリへ一括展開しない。

保存済みのサーバー生成3MFは、`python3 scripts/append-plate.py --repair INPUT OUTPUT MAX_BYTES`で別ファイルへ修復できる。出力先は新規ファイルに限り、元のファイル・G-code/md5・モデル配置・スライス設定は変更しない。ストレージへの反映はこのスクリプトの対象外。反映時は元の成果物とSQLiteをバックアップし、staging→保存・照合→readyの順序とサイズメタデータの更新が必要。

ZIPを展開せずにコピーし、2000エントリ、番号100、XML/JSON各8MiB、展開後合計MAX_ARTIFACT_MBの8倍、圧縮後MAX_ARTIFACT_MBの上限を検証する。暗号化・重複名・不正パス・DTD/実体宣言を拒否。新しい集合参照はストレージ保存後にSQLiteで確定し、途中の成果物はジョブ領域と共に清掃する。

追加の実CLI試験は`npm run test:slice -- --append MODEL`。通常の1枚に続いて2枚追加し、同じプレートUUID、各結果UUID、選択G-code、元のG-code不変を検証する。専用DATA_DIRを使い、実ストレージへ保存するが印刷はしない。

実ツールの実行結果・環境差・未検証項目は[検証記録 #10](https://github.com/hapo31/pi_wedge/issues/10)、過去の調査・導入時の記録は[Issue #12](https://github.com/hapo31/pi_wedge/issues/12)を参照。追加の検証結果もIssueへ記録する。
