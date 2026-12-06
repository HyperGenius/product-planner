---
paths:
  - "backend/app/**/*equipment*"
  - "backend/scripts/equipment_ledger/**"
  - "backend/__tests__/**/*equipment*"
  - "frontend/src/**/*equipment*"
  - "frontend/src/app/master/equipments/**"
  - "frontend/src/components/equipments/**"
  - "supabase/migrations/*equipment*"
---

# 設備マスタ（設備台帳・呼称・設備グループ）

- **設備台帳（`equipments.ledger_no` 等、Issue #486）**: 設備マスタは顧客の設備台帳が正典で、日報の `〇〇t N号機` の
  `N` を `ledger_no` で照合する。`equipments` の UNIQUE は `(tenant_id, ledger_no)`（部分）と表示名（後述）の2本で、
  ルーターは制約名で振り分けて 409 `duplicate_ledger_no` / `duplicate_display_name` を返す。設備ごとに表示名と同名の
  1台グループがある（初期移行で作成。以降は `equipments` の INSERT トリガー `trg_create_solo_equipment_group` が作る。Issue #512）ので、
  **設備名を一括で変えるときは同名1台グループも合わせる**。表示名・グループ名の入れ替え・玉突きは
  UNIQUE を踏むので一時名を経由する（`scripts/equipment_ledger/apply_equipment_ledger.py` の `order_renames()`）。
  台帳の実データは `scripts/equipment_ledger/_data/`（git 管理外）に置き、リポジトリ・テストに入れない
  - **設備名 `name` は一意ではない**（台帳に同名の設備がある。Issue #501）。一意なのは表示名 `COALESCE(short_name, name)`
    （式インデックス `equipments_tenant_id_display_name_key`、409 `duplicate_display_name`）で、同名の設備は呼称で区別する。
    設備を名前で引く処理（ON CONFLICT・名称→ID の辞書・対応付け）を書くときは、同名が複数ある前提で表示名で引くか、
    複数当たったら確定しない。名称と呼称を変えるときは1回の UPDATE でまとめて書く（別々に書くと途中で表示名の UNIQUE を踏みうる）
  - **呼称（`equipments.short_name`）**: `name` は台帳の正式名称で長いので、画面に設備名を出すときは
    「呼称があれば呼称、無ければ `name`」の表示名を使う（Backend `equipment_display_name()` /
    Frontend `equipmentDisplayName()`。`equipment.name` を直接描画しない）。同名の設備を見分ける補足（正式名称・メーカー・
    製造番号）は `equipmentDetailLabel()`。ガントは設備名ではなく**設備グループ名**を出すので、1台グループの名前は呼称に揃える
  - **設備マスタ画面（Issue #503）**: 用途は社長・設備管理者の棚卸し。一覧は台帳番号・呼称・正式名称・所属グループの4列に絞り、
    台帳の全項目・編集・削除・グループ設定は行クリックで開く詳細シート（`components/equipments/equipment-detail-sheet.tsx`）に置く。
    編集はシート内でフォームに切り替え、ダイアログを重ねるのは削除確認とグループ設定だけにする。一覧に列を足すときはマスタ共通の
    幅（`max-w-[860px]`）に収まるかを確認する
  - **設備グループのキャッシュ**: グループの `member_names` / `member_count` はグループ一覧（`['equipment-groups']`、
    `GET /equipment-groups`）が返すので、メンバーや設備を変えるミューテーションはメンバーのクエリだけでなくグループ一覧も
    無効化する（工程ルーティングのプルダウンのラベル・グループ管理タブの絞り込みが古いまま残る。Issue #512）
  - **1台グループの表示**: 画面では1台のグループをグループ名ではなくメンバーの設備の表示名で出す（`groupDisplayName()` /
    `formatGroupLabel()`）。1台グループの名前は設備名・呼称の変更に追従しないため。integration テストで設備を作ったら、
    テナントを消す前に `equipment_groups` も消す（トリガーが作ったグループが `equipment_groups.tenant_id` の FK で残り 23503 になる）
