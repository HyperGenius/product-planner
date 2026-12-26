# 製品マスタ機能

## 概要

製品・品番の登録・管理を行うマスタデータ画面。
`/master/products` からアクセスし、製品の CRUD 操作・工程管理・有効/無効切り替えを提供する。
マスタ画面の**基準実装**として設計されており、他マスタ画面のリファクタリング時の参照元となる（→ [マスタ管理画面 設計ガイド](./master-screen-design.md)）。

## URL

| パス | 説明 |
|---|---|
| `/master` | マスタデータカード一覧（各マスタへのナビゲーション） |
| `/master/products` | 製品マスタ一覧 |
| `/master/products?sort=product_code&page=2` | ソート・ページ状態付き URL の例 |
| `/master/products/[id]/lead-time` | 完了までの日数（Issue #824。[product-lead-times.md](product-lead-times.md)） |
| `/master/products/merge` | 重複製品の統合（`president` / `platform_admin` のみ。Issue #515） |

## データモデル

```typescript
interface Product {
  id: number
  name: string        // 品名（図面管理アプリ「ズメーン」の品名）
  code: string | null // 図番（ズメーンの図番）。未突合・未移行テナントの既存行は NULL があり得る
  is_active: boolean
  has_process: boolean  // 工程が1件以上登録されているか（#223 追加）
  tenant_id: string
  created_at: string
}
```

### カラムの意味（Issue #352）

`products` の各レコードは図面管理アプリ **「ズメーン」** の図番・品名を正とする。

| カラム | 対応するズメーンの項目 | 備考 |
|---|---|---|
| `code` | 図番 | 実質的な識別子。`unique(tenant_id, code)` があるが `code IS NULL` の行同士は重複可（Postgres の UNIQUE は NULL を対象外にするため）。未突合・未移行テナントの既存行は NULL のまま残る。全テナントの図番が揃った時点で `NOT NULL` 化を別 Issue で検討 |
| `name` | 品名 | `NOT NULL` |

- カラム名のリネームは行わず、意味を上表に固定した。旧 `type` 列は #352 で `DROP COLUMN` 済み。
- ズメーンからの取り込みは 1 回限りのスクリプト `backend/scripts/import_zumen_products.py`
  で行う。ズメーン側・products 側ともに表記揺れが多く機械的な完全同期は危険なため、
  **正規化（NFKC＋空白除去＋大文字化）した完全一致で突合できた既存 `products` の `code` に
  図番を書き込むだけ**にとどめる。品名 (`name`) の同期・CSV にしか無い図番の新規作成・
  曖昧一致の適用は行わない（必要が発生した段階で個別対応）。継続同期は別 Issue。
- 上記の結果、`code` が入るのは Tier 1 で突合できた行のみ。突合できなかった既存行や
  未移行テナントには旧データ（`code` が NULL で `name` に図番が入っている）が残るため、
  `product_matching_service.py` のフォールバックは当面維持する（全テナント移行後に別 Issue で撤去）。
  製品マスタ一覧の表示（下記）はこのような行でも `name` をそのまま品名として表示するだけで、
  `code` を補うヒューリスティックは持たない（`name` は常に実データなので、これで問題ない）

## 表示ロジック

検索フィルタと一覧表示で必ず同じ関数（`resolveProductDisplay()` in `page.tsx`）を通し、
表示ロジックを一元化する：

```typescript
const displayCode = product.code   // 図番として表示（NULL なら「－」）
const displayName = product.name   // 品名として表示（NOT NULL のため常に実際の値）
```

- 図番 = `code`（NULL の場合は「－」と表示。読み上げは「図番未設定」）、品名 = `name`（常にそのまま表示）
- `name` は NOT NULL のため「品名未設定」という表示は行わない。過去は `code` が NULL の未移行行
  （`name` に図番相当の値が入っている行）を吸収するため `name` を図番欄へ繰り上げ、品名側を
  「品名未設定」とするヒューリスティックだったが、`name` に実際の品名が入っている通常の行
  （編集で図番だけ空にした場合等）まで「品名未設定」と誤表示してしまう不具合があったため撤去した
  （Issue #435）。注文一覧向けの `splitProductCodeName`（`order-utils.ts`）はこの前提を引き続き
  使うため、製品マスタでは使わない

一覧セル内の視覚的な優先度は **品名＝主テキスト（`text-sm font-medium`）／図番＝副次テキスト（`text-xs text-muted-foreground`）** とする（表示順自体は図番が1行目・品名が2行目のまま変更なし）。
品名は必須項目で製品を最も具体的に表す文字列であるのに対し、図番は任意項目（未設定の製品が存在する）であるため。
なお `product-selector.tsx` は単一行で `図番 - 品名` の表記のみ（色分けなし）のため本変更の対象外。

## 機能一覧

### 一覧表示

- 5列構成：図番/品名 / 完了までの日数（真ん中の値 / 8割が収まる日数。[product-lead-times.md](product-lead-times.md)） / 工程登録状況 / 状態 / 操作メニュー
- 値の種類（推定を含む・件数が少ない・日報から推定・計算値・作り置きのみ）は文字でなくアイコンで出す。定義は `lead-time-cell.tsx` の
  `LEAD_TIME_MARKS` で、見出しの横の「?」（`ProductListHelp`）も同じ定義から説明を並べる
- ページは画面の高さに収め、表の中だけをスクロールする（`ListPageLayout` の `belowMasterNav` ＋ `ScrollTable`）。ページ・並び順を変えると表の先頭に戻る
- 1ページ `PAGE_SIZE = 20` 件。件数が超えた場合のみページネーション表示
- コンテンツ幅上限 `max-w-[860px]`（`master/layout.tsx` で全マスタ共通適用）

### 検索・フィルター・ソート

- テキスト検索：図番・品名を横断検索
- ステータスフィルター：すべて / 有効 / 無効 / 工程未登録。**既定は「有効」**で、無効な製品は
  明示的にフィルタを切り替えたときだけ表示される（製品マスタ以外の画面には一切出さない方針）。
  例外として `?highlight=<id>` が無効な製品を指す場合のみ、その行を見せるため自動で「すべて」に切り替える
- 並べ替えセレクト：登録順 / 図番順 / 品名順 / 日数が短い順 / 日数が長い順（URL の `?sort=` 値は `created_at` / `product_code` / `name` /
  `lead_time_asc` / `lead_time_desc`）。日数で並べるときは真ん中の値が出ている製品だけにする（日報から推定した値・計算値も含む）
- ソート・ページ状態は URL クエリパラメータ（`?sort=`, `?page=`）に保持
- `?highlight=<id>` はその製品のページへ移動して行を強調する。利用者がページ送り・検索・絞り込み・並び順の変更をしたら URL から外す
  （残すと、強調した行のページへ戻される）
- テキスト検索・ステータスフィルター・並び順を変更すると `page` を自動的に `1` にリセットする（#309）。ただし `?page=N` を含む URL への直接アクセス（初回マウント時）はリセット対象外

### ケバブメニュー（⋮）

| 項目 | 権限 | 動作 |
|---|---|---|
| 編集 | 全員 | 図番・品名を変更するダイアログ（作成・編集とも 図番=`code` / 品名=`name` に統一。作成時は図番必須、編集時は品名必須） |
| 工程管理 | 全員 | 製造工程ルーティングを管理（`ProductRoutingsDialog`） |
| 表記ゆれ履歴 | 全員 | メール起票時の製品名表記ゆれ修正履歴を表示。自動マッチ由来の未検証エントリには「未確認」バッジを表示し、その場で別製品への付け替え・削除ができる（`ProductNameAliasHistoryDialog`、#347 / #350 / #351） |
| 有効化 / 無効化 | admin のみ | 確認モーダル経由で状態変更 |
| 削除 | admin のみ | 確認ダイアログ付き（取り消し不可） |

### 有効/無効切り替え

- 確認モーダルで製品名・影響範囲（新規受注の選択候補から除外）を表示してから実行
- 無効化した製品は製品選択プルダウン（`product-selector.tsx` ＝ 新規受注・受注編集・受注分割で共用）から
  自動的に除外される。製品を列挙する UI は全てこのコンポーネント経由のため、無効な製品が
  プルダウンに出るのは製品マスタ画面の「すべて」「無効」フィルタ選択時のみ

## 関連ファイル

| ファイル | 役割 |
|---|---|
| `frontend/src/app/master/layout.tsx` | 全マスタ共通幅制限 |
| `frontend/src/app/master/page.tsx` | マスタデータトップ（カード一覧） |
| `frontend/src/app/master/products/page.tsx` | 製品マスタ一覧ページ（基準実装） |
| `frontend/src/hooks/use-products.ts` | TanStack Query フック群 |
| `frontend/src/hooks/use-tenant-members.ts` | `useCurrentMember()` フック（権限制御） |
| `frontend/src/components/master-pagination.tsx` | 共通ページネーション |
| `frontend/src/components/product-routings-dialog.tsx` | 工程管理ダイアログ |
| `frontend/src/components/product-routings-help.tsx` | 工程管理ダイアログのヘルプ（#717） |
| `frontend/src/lib/routing-time-utils.ts` | 工程の段取り・1個あたりの時間（秒）を表の表示用に分・時間に直す（#717） |
| `frontend/src/components/product-name-alias-history-dialog.tsx` | 表記ゆれ履歴ダイアログ。未確認バッジ・付け替え/削除アクション（#347 / #350 / #351） |
| `frontend/src/components/product-selector.tsx` | 受注入力の製品選択（有効製品のみ表示） |
| `backend/app/routers/master/products.py` | REST API エンドポイント（`GET` / `PATCH` / `DELETE /products/{id}/aliases[/{alias_id}]` を含む） |
| `backend/app/services/product_alias_service.py` | 製品名別名の記録サービス（#347 / #350 / #351） |
| `backend/app/repositories/supa_infra/master/product_name_alias_repo.py` | `product_name_aliases` / `product_name_alias_history` のリポジトリ |
| `backend/app/services/product_spec_parser.py` | 品名から (接頭辞, 直径, 長さ, 材質) を読み取る純粋関数（#515。#516 の類似警告でも使う） |
| `backend/app/services/product_merge_service.py` | 重複製品の統合の候補検索・事前チェック・実行（#515） |
| `supabase/migrations/20261016000000_add_merge_products.sql` | RPC `merge_products` と `product_name_alias_history` の UPDATE ポリシー（#515） |
| `frontend/src/components/product-merge/` | 重複製品の統合画面（#515） |
| `frontend/src/hooks/use-product-merge.ts` | 統合の候補・プレビュー・実行のフック（#515） |
| `backend/app/services/product_similarity_service.py` | 入力の品名に似た既存製品の検索（`select_similar_products()` は純粋関数）（#516） |
| `frontend/src/components/similar-products-warning.tsx` | 作成・編集ダイアログの類似製品の警告欄（#516） |
| `frontend/src/lib/product-merge-utils.ts` | 統合画面の表示規則（統合できない理由・止める理由の文言等）（#515） |

### 図番の重複（409 `duplicate_product_code`）

`products` は `UNIQUE (tenant_id, code)`。作成（`POST /products`）・更新（`PATCH /products/{id}`）で同じ図番に当たると、
`DuplicateRecordError` を 409 に変換する（変換しないと 500 になり、画面には原因の分からない失敗しか出ない）。

- 応答の `detail` は `error` / `message` / `conflicting_product`（`id` / `code` / `name` / `is_active`。`ProductRepository.find_by_code()` で引く。引けなければ省略）。
  生の DB 制約名は載せない。
- 画面（作成・編集ダイアログ）は図番の入力欄の下に「この図番は製品「○○」（無効）で使われています」を出す
  （`duplicateProductCodeMessage()`）。衝突先が無効だと既定の一覧に出ないので、無効であることも伝える。図番を書き換えると消える。
  重複以外の失敗は従来どおりトースト。

## 工程ルーティング (process_routings)

製品ごとの製造工程を管理する。工程管理ダイアログ（`ProductRoutingsDialog`）から CRUD 操作を行う。

### データモデル

| カラム | 型 | 説明 |
|---|---|---|
| `id` | `bigint PK` | |
| `product_id` | `bigint FK` | |
| `sequence_order` | `int` | 工程の実行順序（製品内でユニーク制約） |
| `process_name` | `text` | 工程名 |
| `equipment_group_id` | `bigint FK \| NULL` | NULL = 設備不要工程 |
| `setup_time_seconds` | `int` | 段取り時間（秒） |
| `unit_time_seconds` | `numeric(10,4)` | 1個あたり加工時間（秒） |
| `is_confirmed` | `boolean DEFAULT false` | 工程確定フラグ（#197 追加） |
| `confirmed_by` | `uuid FK \| NULL` | 確定したユーザーの ID（audit 用、#197 追加） |
| `confirmed_at` | `timestamptz \| NULL` | 確定日時（audit 用、#197 追加） |

### 工程確定フラグ (`is_confirmed`) について

工程情報はベテラン社員の暗黙知であるため、初期登録時点で完全でなくてよい設計になっている（詳細: [`docs/specs/ROUTING_INPUT_FLOW_AND_CONFLICT.md`](../specs/ROUTING_INPUT_FLOW_AND_CONFLICT.md)）。

- `is_confirmed=false` の工程を含む製品の受注は、シミュレーションは実行できるが**ガントチャートへの確定登録ができない**
- 工程が 0 件の製品も同様にガント登録不可
- 確定操作時は `confirmed_by`（ユーザー ID）と `confirmed_at`（タイムスタンプ）が自動記録される

admin ロール限定の確定 UI はダイアログに実装済み（✅ Issue #199）。

### `has_process` フラグ（#223 追加）

`ProductRepository.get_all()` が `process_routings` リレーションの件数を見て `has_process: bool` を計算して返す。
工程が 1 件以上登録されていれば `true`。

製品一覧では「工程登録状況」列として表示する。`has_process=false` の製品は、新規注文フォームの製品プルダウンで警告アイコンを表示する（#224）。

### 工程管理ダイアログのレイアウト（Issue #717）

工程の並び・設備グループ・時間をひと目で確かめられるよう、登録済み工程の表を**ダイアログの全幅**で出す
（以前は右に「個数からの目安」「日報で追わない工程」「工程追加」の列があり、表の工程名・設備グループが1〜2文字幅に圧縮されて縦に折り返していた）。

- 上から「登録済み工程の表」→「工程を追加／工程を編集のフォーム（1行。本文の幅が `52rem` 未満なら2列に折り返す）」→「個数からの目安」の順に縦に並べる。
  2列にするかは画面の幅ではなく本文の幅（`@container`）で決める
- 表の列は「順序｜工程名｜設備グループ｜段取り｜1個あたり｜確定」。`table-fixed` で固定幅の列以外の幅を工程名と設備グループで分け、見出しは `whitespace-nowrap` で1行にする。
  狭い幅でも `min-w-[40rem]` より縮めない（はみ出す分は表の枠の中で横にスクロールする）。sticky の見出しが効くよう、shadcn の `Table`（自前の `overflow-auto` の div を挟む）ではなく素の `<table>` にしている
- 段取り・1個あたりの時間は、表では `formatRoutingSeconds()`（`lib/routing-time-utils.ts`）で分・時間に直して出す（`1800` → `30分`、`90` → `1分30秒`、0 は `－`）。入力・保存は秒のまま（フォームのラベルは「段取り (秒)」「1個あたり (秒)」）
- **編集・削除は行を押して表の下のフォームで行う**（行ごとの編集・削除のアイコンは廃止）。行は `tabIndex` と Enter／Space でも選べ、選んだ行は背景と左端の印・`aria-selected` で示す。
  行の中の上下・確定のボタンは `closest()` で除外して編集に切り替えない。削除はフォームが「工程を編集」のときだけ出し、確認ダイアログを経て下書きから消す。
  入力途中で別の行を押すと、下書きに入っていないフォームの値は捨てる
- **日報で追うかの設定（#681）はこのダイアログに置かない**。工程名の単位で全製品に効く設定で、判断の材料（日報の書かれ方）があるのは日報の実績の「製品の工程を日報に合わせる」（`/master/daily-reports/processes/[productId]`）なので、設定はそこだけで行う。
  ダイアログは `GET /untracked-process-names` も読まない
- **工程名は登録済みの工程名から選ぶ**（Issue #752。`ProcessNameCombobox`、`components/products/process-name-combobox.tsx`）。現場の担当者が工程名を打たずに済むよう、
  工程名の欄は押すと一覧が開くコンボボックスにしている。選択肢は全製品の工程名（`GET /daily-reports/process-names`、`useMasterProcessNames()`。重複なし・名前順）に、
  このダイアログで足した未保存の工程名を後ろに足したもの。検索欄は部分一致で絞り込み、一覧に無い名前を入れると「新しい工程名「…」」の項目が出て、そのまま使える
  （前後の空白は除く。登録済みと同じ名前なら出さない）。同じ工程を製品ごとに別の書き方で登録すると、日報の工程の結び付け（工程名の単位）が分かれるため、既存の名前を選ぶ操作を主にしている。
  タッチ操作の端末（`pointer: coarse`）では開いたときに検索欄へフォーカスせず、ソフトキーボードで一覧が隠れないようにする。
  工程ルートを一括保存したら工程名の一覧のクエリ（`MASTER_PROCESS_NAMES_QUERY_KEY`）も取り直す
- 保存のタイミング・行での編集・時間の単位・目安の前提などの説明はダイアログの本文から外し、タイトルの横の「?」（`ProductRoutingsHelp`、`PageHelp` を使用）に置く
- 見た目は E2E `e2e/product-routings-dialog-layout.spec.ts`（API は `page.route()` で固定）がデスクトップ・タブレット横・縦の3つの幅で見出しの高さ・列幅・ダイアログが画面に収まるかを確かめ、スクリーンショットを `test-results/product-routings-dialog/` に残す

---

## 別名辞書 (product_name_aliases)

<!-- 関連 Issue: #347（基本実装）/ #349（顧客スコープ化）/ #350（由来記録・承認依頼時の自動反映）/ #351（製品マスタからの直接編集・削除） -->


メールから受注下書きを自動起票する際に製品名の表記ゆれで未マッチ・誤マッチと
なった明細を、担当者（`order_handler`）が下書きの `product_id` を選び直すことで
修正するフローがある（詳細: [email-order-intake.md](./email-order-intake.md)）。
この修正結果を「生テキスト（`raw_text`）→ 製品」の対応として蓄積し、以後の
自動マッチングで pg_trgm 曖昧検索より優先して使う。別名登録自体は
`president` の承認を必要とせず、`order_handler` 権限で完結する。

別名は**顧客単位でスコープする**（Issue #349）。「同じ顧客の中でも複数の呼び方を
する（1顧客:N別名）」「別の顧客が同じ表記で別の製品を指す」実態があり、
テナント単位（`(tenant_id, raw_text)` UNIQUE）のままだと顧客間の表記衝突で
後勝ちの上書き・誤マッチが起きるため。`customer_id` はメール/PDF起票パイプラインで
明細ごとに既に解決済み（[customer-draft-auto-create.md](./customer-draft-auto-create.md)
により下書き顧客を含め必ず解決される）で、辞書検索・UPSERT に渡すだけでよい。
下書き顧客（`customers.status='draft'`）でも別名登録は行い、顧客が後日「正規顧客」に
確定されても `customer_id` は不変のため別名は引き継がれる。

### 由来（source, Issue #350）

別名エントリ・履歴に `source` を持たせ、対応関係がどの程度確からしいかを区別する。

| 値 | 意味 |
|---|---|
| `manual_correction` | 担当者が下書き注文の `product_id` を明示的に修正した、または製品マスタから直接付け替えた。人間の確認済み |
| `auto_match_unreviewed` | pg_trgm 自動マッチのまま担当者が承認依頼を送信した（#350）。担当者の目は通ったが明示的な修正・確認はしていない推定値 |
| `daily_report` | 日報の商品名を事務担当者が対応付けた（#488、`POST /daily-reports/name-aliases/product`）。人間の確認済み。詳細は [daily-report-agent.md](daily-report-agent.md#日報の名寄せと別名辞書issue-488) |

同一キー（`(tenant_id, customer_id, raw_text)`）への UPSERT 時の `source` の扱い:

- 人間の確認済み（`manual_correction` / `daily_report`）は常に優先（既存が `auto_match_unreviewed` なら格上げする）
- `auto_match_unreviewed` は既存の確認済みを格下げしない（`product_id` の更新はするが `source` は据え置き）

### データモデル

| テーブル | カラム | 説明 |
|---|---|---|
| `product_name_aliases` | `id`, `tenant_id`, `customer_id` (FK, `ON DELETE CASCADE`, `NOT NULL`), `product_id` (FK, `ON DELETE CASCADE`), `raw_text`, `source` (`manual_correction`/`auto_match_unreviewed`/`daily_report`, 既定 `manual_correction`), `created_by`, `created_at`, `updated_at` | `(tenant_id, customer_id, raw_text)` ごとに最新の対応を1件保持（`raw_text` は `extracted_product_name` と同じ `TRIM()` のみの正規化）。`(tenant_id, customer_id, raw_text)` UNIQUE。同一キーへの再修正は UPSERT（上書き） |
| `product_name_alias_history` | `id`, `tenant_id`, `customer_id` (FK, `ON DELETE SET NULL`), `customer_name_snapshot`, `product_id` (FK, `ON DELETE SET NULL`), `product_name_snapshot`, `raw_text`, `changed_by`, `changed_at`, `action` (`created`/`updated`/`deleted`), `source` (`manual_correction`/`auto_match_unreviewed`/`daily_report`), `source_order_id` (FK, `ON DELETE SET NULL`), `source_order_label_snapshot` | 追記のみの修正履歴。製品削除・注文削除・顧客削除で行が消えないよう `ON DELETE SET NULL` とし、削除後も文脈が読めるようスナップショット列（顧客名・製品表示名・注文ラベル）を保持する。製品マスタからの直接編集・削除は `source_order_id=NULL`、`source_order_label_snapshot` に「製品マスタからの直接修正 / 直接削除」を入れる |

`orders` にも `product_id_manually_corrected boolean NOT NULL DEFAULT false` を追加（#350）。
`PATCH /orders/{id}` で `product_id` が変更されたら `true` にし、一度 `true` になったら
`false` へは戻さない。承認依頼時の自動反映フックはこのフラグで二重記録を防ぐ。

### 記録経路

`backend/app/services/product_alias_service.py` に集約。`orders.product_id` を更新する
処理を追加する場合も、これらの関数を通すこと（登録漏れ防止のため個別実装しない）。

| 関数 | 呼び出し元 | `source` |
|---|---|---|
| `record_correction_if_applicable(client, tenant_id, order_before, order_after, changed_by)` | `PATCH /orders/{id}`（`update_order`）で修正前後の `product_id` が異なる場合 / `POST /orders/{id}/split`（`split_order`）で分割後の各明細に `product_id` が設定される場合 | `manual_correction` |
| `record_auto_match_alias_if_applicable(client, tenant_id, order, changed_by)` | `POST /orders/{id}/request-approval`（`request_order_approval`）。ステータス更新・通知の後に呼ぶ | `auto_match_unreviewed` |
| `record_direct_alias_change(client, tenant_id, *, alias_row, action, changed_by, target_product_id=None)` | 製品マスタからの `PATCH` / `DELETE /products/{id}/aliases/{alias_id}`（#351） | 付け替えは `manual_correction`、削除は削除対象の `source` を保持 |
| `register_daily_report_alias(client, tenant_id, *, customer_id, raw_text, product_id, changed_by)` | `POST /daily-reports/name-aliases/product`（#488）。履歴は `source_order_id=NULL`・「日報からの登録」 | `daily_report` |

注文経由の2関数（`record_correction_if_applicable` / `record_auto_match_alias_if_applicable`）は
注文本体の更新とは別トランザクションのベストエフォート処理で、例外は送出せずログのみ。
`record_direct_alias_change` / `register_daily_report_alias` はエンドポイントの主目的そのものの監査記録のため例外を伝播させる。

発火条件（いずれかに該当する場合は記録しない）:

- 対象注文の `source_type` が `email` 以外（手動起票の注文編集では発火しない）
- `extracted_product_name` が未設定 / `customer_id` が未設定
- （手動修正）変更前後の `product_id` が同一（実質的な修正でない）
- （承認依頼）`product_id_manually_corrected=true`（#347 の PATCH フックで既に `manual_correction` として記録済み。二重記録防止）

### マッチングへの反映

`backend/app/services/product_matching_service.py` の `match_product_by_alias(db, tenant_id, customer_id, raw_text)` が
`(tenant_id, customer_id, raw_text)` の完全一致検索を行う。`pdf_order_parsing_service.py` の
`_resolve_product_id(db, tenant_id, customer_id, ...)` はこれを `products.code` 完全一致・pg_trgm 曖昧検索より
前段で呼び出し、一致すればそれらをスキップして即採用する。**該当顧客の別名が無い
場合に他顧客の別名へフォールバックはしない**（誤爆防止。従来通り `products.code`
完全一致 → pg_trgm 曖昧検索へフォールバックする）。

### 履歴の閲覧・直接編集（Issue #351）

`GET /products/{product_id}/aliases` が `product_name_alias_history` の生データ
ではなく、`changed_by` を担当者の表示名に、`source_order_id` を注文へのリンクに
解決した集約レスポンスを返す（`customer_id` / `customer_name_snapshot` / `source` も含む）。
現在も有効な別名（`product_name_aliases` に行が残り、かつこの製品を指している）に
ついては、その**最新の履歴行にのみ `alias_id`** を付与する（過去行・付け替え済み・
削除済みには付かない）。

フロントエンドは製品マスタのケバブメニュー「表記ゆれ履歴」から
`ProductNameAliasHistoryDialog`（`useProductNameAliasHistory` フック）で一覧表示し、
顧客名列の表示と顧客での絞り込みができる。`source='auto_match_unreviewed'` の行には
「未確認」バッジを表示。`alias_id` のある行では以下を承認フロー無し・`order_handler`
権限で実行できる（#347 の「別名登録に承認不要」方針を踏襲）:

- **別製品へ付け替え**: `PATCH /products/{product_id}/aliases/{alias_id}`（body `{ "product_id": <付け替え先> }`）。
  `alias_row.source` を `manual_correction` に更新し、履歴に `action='updated'` を追記
- **削除**: `DELETE /products/{product_id}/aliases/{alias_id}`。確認ダイアログ必須。
  `product_name_aliases` の行のみ削除し、履歴に `action='deleted'` を残す。以後その
  `raw_text` は辞書ヒットせず通常のマッチング（`products.code` 完全一致 → pg_trgm）に
  フォールバックする

いずれも URL の `product_id` が別名の現在の向き先と一致しない場合は 404。

---

## 重複製品の統合（Issue #515）

フィルター製品は品名が「直径×長さ 材質」の形だが、φ の位置（数字の前／後）・`×` の字形（`×` / `x` / `X` / `Ｘ`）・
`L` の位置（`×20L` / `×L20`）・全角半角・空白・材質の括弧（`(SUS100)`）の揺れで、同一製品が複数レコードに分かれている。
受注・工程・別名が重複先に分散するほか、日報の製品照合は「候補が複数なら照合しない」ため照合できない表記が出る。
初回の整理で使う想定で、自動の一括統合はせず、人が1グループずつ確認して実行する。

製品マスタのヘッダの「重複の統合」（`president` / `platform_admin` のみ表示）から `/master/products/merge` を開く。

### 品名の読み取り（`product_spec_parser.parse_product_spec()`）

品名を NFKC で正規化してから `接頭辞 + (φ数字 | 数字φ) + × + (L数字 | 数字L?) + 材質` として読み取る。読み取れない品名は候補にならない。

| 項目 | 比較のしかた |
|---|---|
| 直径・長さ | `Decimal` で数値として比べる（`14.5` と `14.50` は同じ） |
| 材質 | 全角半角・英字の大小・空白・ハイフン・括弧を無視したキー（`normalize_material()`）で比べる |
| 接頭辞 | 品名の先頭の会社名らしき部分（`A社φ10×20L` の `A社`）。空白を除き大文字化したキー（`prefix_key`）で比べる |

日報の製品照合の正規化 `normalize_product_name()` とは別物（あちらは `L` の位置・接頭辞を吸収しない照合キー）。
`L` の直後に英字の材質が続く表記（`×20LCP`）は `L` を長さの記号として読むので、材質が `L` で始まる場合は誤読しうる。

### 画面の構成（Issue #540）

画面は2工程に分ける。**① 重複の組を探す**（`merge-group-list.tsx`）で「候補を抽出」した組の一覧から組を選び、
**② 統合する**（`product-merge.tsx`）で候補の選択・事前チェック・実行を行う。② は選択前も枠を出し、案内文を表示する。
直径・長さ・材質を手入力する「候補を検索」は ① の下の折りたたみ「仕様を指定して探す」に置く（一覧に出ない製品を調べる補助）。
未抽出のときは案内文を出し、「重複の候補はありません」は抽出後にだけ出す。抽出後の一覧は件数・並び順の説明と、
品名・仕様で絞り込む入力欄（全角半角・英字の大小・空白を無視）を持つ。抽出は引き続き手動（下記）。

### 重複の候補の抽出

画面上部の「候補を抽出」を押すと `GET /products/merge-groups` が、テナントの全製品（無効な製品を含む）の品名を読み取り、
(直径, 長さ, 材質のキー) が同じ製品が**2件以上ある組**を返す（`product_merge_service.group_duplicate_products()`）。
品名を読み取れない製品は対象外。組を選ぶと直径・長さ・材質を検索欄に入れて、下の候補一覧（`merge-candidates`）を開く。

| 項目 | 内容 |
|---|---|
| `material` | 検索欄に入れる材質。組の中で最も多い表記（同数なら ID の若い製品の表記） |
| `mergeable` | 接頭辞が同じ製品が2件以上あるか。`false`（接頭辞違いのみ）の組も参考として出し、「接頭辞違いのみ」と表示する |
| 並び順 | 統合できる組が先、その中で件数の多い順 |

全製品を読むので**自動では取得しない**。`useProductMergeGroups()` は `enabled: false` で、ボタンの `refetch()` のときだけ取得する
（統合後のクエリの無効化・ウィンドウのフォーカスでも再取得されない。画面を離れたら結果を捨てる `gcTime: 0`）。
統合を実行した組には、押し直すまで「統合を実行済み」の印を付ける。

### 候補の検索と残す製品の選択

`GET /products/merge-candidates?diameter=&length=&material=` が、テナントの全製品（**無効な製品を含む**）の品名を読み取り、
直径・長さ・材質が一致する製品を返す。各候補の件数: 工程数・工程時間（`unit_time_seconds > 0`）が登録された工程数・
工程時間に小数があるか・受注件数（ステータス別）・別名の件数。

残す製品の初期選択（`default_keep_product_id`）は「正しさ」の順位（`correctness_rank()`）が最上位の候補。
**工程時間が小数まで登録されている（3） > 工程時間が登録されている（2） > 工程が登録されている（1） > 工程なし（0）**。
最上位が複数なら初期選択しない（人が選ぶ）。統合される側はチェックボックスで個別に外せる。

**接頭辞が残す製品と異なる候補（有無の違いを含む）は統合できない**（顧客ごとの別製品の想定。ヒアリング後に製品マスタから手で削除する）。
一覧には参考として出し、チェックできないようにして理由を表示する（Frontend `mergeIneligibleReason()`、Backend も `prefix_mismatch` で止める）。

### 事前チェック（`product_merge_service.plan_merge()`）

`POST /products/merge/preview`（body `{keep_product_id, merge_product_ids}`）が付け替え・削除の件数と、統合を止める理由（`blockers`）を返す。
画面は選択が変わるたびに取得し、止める理由があれば実行ボタンを無効にして理由と該当受注を表示する。`POST /products/merge` も
実行直前に同じチェックをやり直し、止める理由があれば **409 `merge_blocked`**（`blockers` 付き）を返す。

| 止める理由 | 条件 |
|---|---|
| `spec_mismatch` | 統合される製品の直径・長さ・材質が残す製品と違う（読み取れない場合を含む） |
| `prefix_mismatch` | 接頭辞が残す製品と違う |
| `order_conflict` | 付け替えで `orders_dedupe_key`（顧客・製品・納期）が衝突し、統合される側の受注が**送品済み（`shipped`）以外** |
| `routing_mismatch` | 統合される側のスケジュール済みの受注のセグメントが参照する工程の `sequence_order` が残す製品に無い |

受注の重複キーの衝突は (顧客, 納期) ごとに判定する。残す製品の受注があればそれが枠を持ち、無ければ統合される側の送品済み以外
（無ければ送品済み）のうち ID の若い受注が枠を持つ。枠を持てなかった統合される側の受注は、**送品済みなら削除して進め**、それ以外なら止める
（残す側が送品済みで統合される側が生産中の衝突も止める）。顧客・納期が NULL の受注は UNIQUE で衝突しないので対象外。
止まったときは、受注の製品・納期の付け替えや工程の登録を手作業で行ってから再実行する。

### 実行（RPC `merge_products`、1トランザクション・取り消し不可）

`SECURITY INVOKER`（ユーザー JWT、RLS 下）。RPC 自身も `organization_members` でロール（`president` / `platform_admin`）を確認する。
日報の割り付けの置き換え（`replace_daily_report_allocation`）と同じ advisory lock を取り、製品を `FOR UPDATE` でロックしてから、統合される各製品について:

1. 重複キーが衝突する送品済みの受注（プレビューの `deleted_orders`）を削除する（スケジュール等は CASCADE）
2. **スケジュール**（`production_schedules.process_routing_id`）を残す製品の**同じ `sequence_order` の工程**へ付け替える。時刻・設備は変えない（ガントの配置は変わらない）
3. **受注**（`orders.product_id`、ステータスを問わない）・**別名**（`product_name_aliases.product_id`）・**別名履歴**（`product_name_alias_history.product_id`）を残す製品へ付け替える
4. 統合される側の**工程**・**製品**を物理削除する

日報の進捗・未割当実績（`order_process_progress` / `daily_report_unallocated_actuals`）は工程・製品の削除の CASCADE で消え、
cron `compute-daily-report-progress` の次回の再計算で反映される（参照整合性の CASCADE は RLS を受けない）。

プレビュー後に他の操作で状況が変わった場合は、受注の UNIQUE 違反（23505）・付け替えられなかったセグメントによる工程の削除の FK 違反（23503）・
削除する受注の件数の不一致（`P0001`）で全体を失敗させ、API は **409 `merge_conflict`**（固定文言）を返す。削除する送品済みの受注の
添付（`order_attachments`）を別の受注が `source_attachment_id` で参照している場合も FK 違反で止まる。レスポンスに生の DB 例外文言は載せない。

`product_name_alias_history` は追記のみの履歴で UPDATE ポリシーが無かったが、統合で `product_id` を付け替えるため
**`product_id` 列だけ**（列単位の `GRANT UPDATE (product_id)`）を `president` / `platform_admin` に更新できるようにした
（付け替えないと製品の削除で `ON DELETE SET NULL` になり、どの製品の履歴か追えなくなる）。

統合後、Frontend は製品一覧・表記ゆれ履歴（`["products"]` 配下）・受注・ガント・日報の進捗と名寄せのクエリを無効化する
（統合済みの製品 ID で 404 になるプレビューは除く）。

---

## 類似製品の警告（Issue #516）

製品の新規作成・編集ダイアログで、入力中の品名と**直径・長さ・材質が同じ既存製品**があれば「似た製品があります」と警告する。
表記ゆれ（φ の位置・`×` の字形・`L` の位置・全角半角・空白・材質の括弧）による重複登録を、統合（#515）の後に再発させないためのもの。
**警告は登録・保存を妨げない**（ボタンの活性には関与しない）。

- 読み取り・比較は #515 と共通の `parse_product_spec()` / `ProductSpec.same_size_and_material()` を使う。品名から3項目を読み取れなければ警告しない（空を返す）
- 無効な製品も対象に含める。編集時は `exclude_id`（編集中の製品）を除く
- 接頭辞が違う製品（顧客ごとの別製品の可能性）も含め、`prefix_differs=true` として接頭辞を目立たせて表示する。人が別製品かどうか判断する
- 一覧の各行は品名・図番・工程の登録状況（未登録／あり／あり（未確定））を示し、`/master/products?highlight=<id>` へのリンク（別タブ。入力中のダイアログを閉じないため）を持つ

### API

`GET /products/similar?name=&exclude_id=` → `{ products: SimilarProduct[] }`（ID 順）。テナントのメンバーなら誰でも呼べる（製品の新規作成と同じ権限）。
`/{product_id}` より先に登録している（`similar` が `product_id` として解釈されないように）。全製品の品名を読み取る計算なので、画面は入力が止まってから（400ms デバウンス）呼ぶ。

### Frontend

- `SimilarProductsWarning`（`components/similar-products-warning.tsx`）を作成・編集ダイアログに置く。取得は `useSimilarProducts(name, excludeId, enabled)`（クエリキーは `["products", "similar", name, excludeId]`）
- 編集ダイアログは**品名を変更していない間は警告しない**（元の品名と一致するときは問い合わせない。自身は `exclude_id` でも除くが、同じ仕様の別製品が元々ある場合に開いた直後から警告が出ないようにするため）
- 問い合わせの可否はデバウンス後の品名で決める。入力中の値で決めると、デバウンス待ちの間に元の品名で問い合わせてしまう
- `onSelect` を渡すと、似た製品ごとに「この製品に結び付ける」を出す（日報の名寄せの製品の行から登録するときだけ。製品マスタ画面では渡さない。Issue #705）

## 作成ダイアログの共通部品（Issue #705）

製品の作成ダイアログは `CreateProductDialog`（`components/products/create-product-dialog.tsx`）で、製品マスタ画面と日報の名寄せの製品の行
（[daily-report-hub.md](daily-report-hub.md) の「①の行から製品を登録する」）で共有する。図番・品名の入力・必須チェック・類似製品の警告・
`POST /products` を持ち、初期値（`initialValues`）・作成後の処理（`onCreated(product)`。Promise を返すと終わるまで待ってから閉じる）・
類似製品を選んだとき（`onSelectSimilar`）を受け取る。成功のトーストは呼び出し側で出す（製品マスタ画面は「製品を作成しました」）。
入力欄は開いている間だけ描画されるので、開くたびに初期値から始まる。製品を作る入口を足すときはこの部品を使う。

---

## 変更履歴

| PR | 内容 |
|---|---|
| #105 | 製品マスタ画面の再設計（Issue #104）。テーブル列統合・ケバブメニュー・検索フィルター追加 |
| #106 | 並べ替え機能・状態変更モーダル化・ページネーション・幅制限追加（Issue #106） |
| #204 | 工程確定フラグ（`is_confirmed` / `confirmed_by` / `confirmed_at`）をDBに追加（Issue #197） |
| #226 | 製品マスタ画面に工程登録状況（`has_process`）を表示（Issue #223） |
| #227 | 新規注文フォームの製品プルダウンに工程未登録警告を表示（Issue #224） |
| #310 | フィルタ変更時に `page` を1にリセットするよう修正（Issue #309） |
| #347 | メール起票の製品名修正結果を別名辞書（`product_name_aliases`）として蓄積・履歴管理する機能を追加（Issue #347） |
| #349 | 別名辞書を顧客単位でスコープ（`customer_id` 追加・UNIQUE を `(tenant_id, customer_id, raw_text)` に変更）。他顧客の別名へフォールバックしない。履歴に `customer_id` / `customer_name_snapshot` を追加し画面で顧客ごとに確認可能に（Issue #349） |
| #350 | 承認依頼（`POST /orders/{id}/request-approval`）時、自動マッチのままの対応も別名辞書へ反映。別名・履歴に由来 `source`（`manual_correction` / `auto_match_unreviewed`）を追加、`orders.product_id_manually_corrected` フラグで二重記録を防止。UI に「未確認」バッジ（Issue #350） |
| #351 | 製品マスタの表記ゆれ履歴から別名エントリを直接付け替え（`PATCH`）・削除（`DELETE /products/{id}/aliases/{alias_id}`）できるように。`president` 承認不要。履歴 `action` に `deleted` を追加、削除しても監査履歴は保持（Issue #351） |
| #352 | カラムの意味を `code`=図番 / `name`=品名（図面管理アプリ「ズメーン」を正）に固定。旧 `type` 列を `DROP COLUMN`。ズメーン CSV と既存 `products` を正規化完全一致で突合し、一致した行の `code` にだけ図番を書き込む 1 回限りスクリプト `backend/scripts/import_zumen_products.py` を追加（品名同期・新規作成・曖昧一致は行わない。カラムリネーム／ヒューリスティック撤去も見送り、全テナント移行後に別 Issue）。あわせて製品マスタのステータスフィルタ既定を「有効」に変更し、無効な製品は製品マスタ以外に一切表示しない方針を明文化。作成ダイアログが `name`/`code` を旧UI前提で逆に書き込んでいた不整合を修正し、作成・編集とも 図番=`code` / 品名=`name` にラベル・バリデーション・ペイロードを統一。編集で図番を空にした場合は空文字ではなく `null` を送る（`UNIQUE(tenant_id, code)` 対策）。読み取りモデル `Product.code` / フロント型 / `ProductUpdate.code` を nullable にし、作成時のみ `code` 必須（`ProductCreateSchema`）。突合スクリプトは CSV の図番重複を正規化キーで判定して非決定的 UPDATE を防止（Issue #352） |
| #488 | 日報の名寄せで、日報の商品名の別名を `source='daily_report'` で登録できるように（`register_daily_report_alias()`）。確認済みの由来として `auto_match_unreviewed` より優先（Issue #488） |
| #515 | 表記ゆれで重複登録された製品の統合画面（`/master/products/merge`）を追加。品名から (接頭辞, 直径, 長さ, 材質) を読み取る `product_spec_parser`、候補検索・事前チェック（受注の重複キーの衝突・工程の対応）の `product_merge_service`、1トランザクションで付け替え・削除する RPC `merge_products`。`product_name_alias_history` の `product_id` 列だけ president / platform_admin に UPDATE を許可（Issue #515） |
| #515 (追加) | 「候補を抽出」で直径・長さ・材質が同じ製品の組を一覧にする `GET /products/merge-groups` を追加。ボタンを押したときだけ取得し、組を選ぶと候補一覧を開く（Issue #515） |
| #516 | 製品の新規作成・編集ダイアログに類似製品の警告を追加。`GET /products/similar`・`product_similarity_service`・`SimilarProductsWarning`。警告は登録を妨げない（Issue #516） |
| #705 | 作成ダイアログを共通の `CreateProductDialog` に切り出し、日報の名寄せの製品の行から登録できるように。類似製品の警告に「この製品に結び付ける」（`onSelect`）を追加。製品マスタ画面の作成ダイアログの説明文を削除（Issue #705） |
