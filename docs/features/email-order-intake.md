# メール起票による注文入力設計

メールトリガーによる注文 API 入力機能のための基盤設計。
注文番号の任意化・起票元区分・生メール本文保存を実装し、将来のメール解析パイプラインと接続できる土台を提供する。

---

## 背景と目的

従来の注文入力は手動フォーム入力のみを前提としており、以下の課題があった。

- `order_number` が必須のため、メール解析結果から自動起票する際に採番ロジックが必要
- 起票元（手動 / メール）の区別ができず、運用上の混乱が生じやすい
- 生メール本文を保存できないため、解析ミス時の確認・修正が困難

本機能では DB スキーマ・バックエンド・フロントエンドを横断的に拡張し、メール起票の土台を整える。

---

## DBスキーマ変更 (#155)

### orders テーブル変更点

| カラム | 変更前 | 変更後 |
|---|---|---|
| `order_number` | `text NOT NULL` | `text NULL` (任意化) |
| (なし) | — | `source_type text NOT NULL DEFAULT 'manual'` |
| (なし) | — | `source_raw text NULL` |

### UNIQUE 制約

```sql
-- 変更前: テーブル制約
UNIQUE(tenant_id, order_number)

-- 変更後: 部分ユニークインデックス (NULL を除外)
CREATE UNIQUE INDEX orders_tenant_id_order_number_idx
  ON orders (tenant_id, order_number)
  WHERE order_number IS NOT NULL;
```

NULL 同士は重複とみなされないため、注文番号なしの注文を複数同一テナントに作成できる。

### source_type 値

| 値 | 説明 |
|---|---|
| `manual` | 手動フォーム入力（デフォルト） |
| `email` | メールトリガーによる自動起票 |

---

## バックエンド設計

### Pydantic スキーマ (`order_schema.py`)

```python
class OrderCreate(BaseSchema):
    order_number: str | None = Field(None, alias="order_no")  # 任意
    product_id: int
    quantity: int
    deadline_date: str | None = Field(None, alias="desired_deadline")
    customer_id: int | None = None
    source_type: str = Field("manual")   # 'manual' | 'email'
    source_raw: str | None = None        # メール本文 (email 時のみ使用)
```

### API リクエスト例

**手動起票（注文番号あり）**
```json
POST /orders/
{
  "order_no": "ORD-2026-001",
  "product_id": 1,
  "quantity": 100
}
```

**手動起票（注文番号なし）**
```json
POST /orders/
{
  "product_id": 1,
  "quantity": 100
}
```

**メール起票**
```json
POST /orders/
{
  "product_id": 5,
  "quantity": 50,
  "source_type": "email",
  "source_raw": "件名: 発注のご依頼\n\n山田製作所 鈴木です。\n製品コード ABC-500 を50個発注したく..."
}
```

---

## フロントエンド変更

### 型定義 (`frontend/src/types/order.ts`)

```typescript
interface Order {
  order_no: string | null          // null 許可
  source_type: 'manual' | 'email' // 追加
  source_raw?: string              // 追加
  // ...既存フィールド
}

interface OrderCreate {
  order_no?: string                // 任意に変更
  // ...既存フィールド
}
```

### 注文番号フィールド

`/orders/new` および編集ダイアログで注文番号を任意入力に変更。

- ラベル: `注文番号（任意）`
- プレースホルダー: `例: ORD-20260125-001（空白可）`
- バリデーション: `z.string().optional()`

### メール本文表示UI

注文詳細ページ (`/orders/[id]`) で `source_type === 'email'` かつ `source_raw` が存在する場合、
折りたたみ式パネルでメール本文を表示する。

```tsx
{order.source_type === 'email' && order.source_raw && (
  <details className="rounded-lg border bg-muted/50 p-4">
    <summary className="cursor-pointer text-sm font-medium">
      メール本文を表示
    </summary>
    <pre className="mt-2 text-xs whitespace-pre-wrap break-words text-muted-foreground">
      {order.source_raw}
    </pre>
  </details>
)}
```

### 注文番号 null 時の表示フォールバック

```tsx
// 詳細ページヘッダー
<h1>{order.order_no ?? `注文 #${order.id}`}</h1>

// 基本情報 dl 内
<dd>{order.order_no ?? <span className="text-muted-foreground">未設定</span>}</dd>
```

### 数量 null 時の表示フォールバック（Issue #414）

メール起票で数量を抽出できなかった場合、`orders.quantity` は `0` ではなく `null` で
保存される（migration `20260618000000_gmail_intake_v2.sql` で `NOT NULL` を解除。
担当者が後から確認する運用）。この状態の受注は基本的に `status='draft'`。

- フロントの型 `Order["quantity"]` は `number | null`。
- 表示側は必ず null セーフに扱う。注文一覧の数量セル（`order-table-row.tsx`）は
  顧客・希望納期セルと同じ `AlertCircle + 未設定` のプレースホルダにフォールバックする
  （`null` のまま `.toLocaleString()` を呼ぶとページ全体が client-side exception でクラッシュする）。

```tsx
{order.quantity != null ? order.quantity.toLocaleString("ja-JP") : /* 未設定バッジ */}
```

---

## メール解析パイプライン（実装済み）

`backend/app/services/` 配下に以下のサービスが実装済み。Supabase Edge Function + pg_cron（詳細は [docs/infra/supabase-pgcron-parse-order-pdfs.md](../infra/supabase-pgcron-parse-order-pdfs.md) 参照）から `/api/cron/gmail-poll` → `/api/cron/parse-order-pdfs` の順に叩くことで動作する。1段目の `gmail-poll` は `poll_unread_emails()` を呼び出す（下記「2段階Cronのスケジューリング設計」参照）。

### 処理フロー（Issue #280 でPDF添付・非PDF添付・添付なしを統一）

以前は非PDF添付・添付なしメールのみ `poll_unread_emails()` 内で即座に単一の `orders`
行を作成していたが、「1メール = 1受注」前提が崩れているケース（1通に複数品番・複数月分の
内示数量が含まれる等）に対応するため、Issue #280 で **すべてのソース種別（PDF添付・非PDF
添付・添付なし）を同じステージング経路に統一**した。実際の注文情報抽出・`orders` 生成は
`gmail_service.py` からは行わず、`parse_pending_order_pdfs()`（cron）が非同期に行う。

```
[Cron/タイマー]
  → poll_unread_emails() [gmail_service.py]
      │
      ├─ 1. Gmail ラベル `pp-pending/{テナント名}` の未読メール一覧取得
      │      → ラベルを `pp-processing/{テナント名}` に移動（二重処理防止）
      │
      ├─ 2. メール本文取得（base64 デコード、マルチパート MIME 対応）
      │
      ├─ 3. テナント解決（`gmail_label_tenants` テーブルからテナント ID 取得）
      │
      ├─ 4. 添付ファイル取得（ネストした parts も再帰探索）。zip 添付は中の PDF に
      │      置き換える（Issue #724、[zip 添付の展開](#zip-添付の展開issue-724)）。PDF添付が
      │      あれば **その全件** を対象にし、PDFが無ければ最初の添付を使う
      │      （Issue #384。社長が複数顧客の注文書PDFを1通にまとめて転送する運用に対応）
      │
      ├─ 5. 顧客マッチング [customer_matching_service.py]
      │      送信者メールアドレスで検索 → 未登録の場合は draft 顧客を自動作成
      │      （受注メールか否かに関わらず、メール単位で1回だけ解決する。
      │       束ね添付メールでは全ステージング行にこの customer_id が入るが、
      │       各PDFを正しい顧客へ紐づけ直す処理はパース時に行う。Issue #385。
      │       詳細は [pdf-order-parsing.md](pdf-order-parsing.md#束ね添付での-pdf-単位の顧客解決issue-385)）
      │
      ├─ 6. 添付ファイルを Storage にステージング保存し、`order_attachments` に
      │      order_id=NULL のステージング行をINSERT。**PDF添付が複数ある場合は
      │      添付ごとに1行ずつ**（Issue #384）。PDFが無い/添付なしの場合は
      │      従来どおり1行のみ（storage_path は添付が無ければ空文字）
      │
      └─ 7. ラベルを `pp-done/{テナント名}` に移動
             （失敗時は `pp-error/{テナント名}` に移動）
```

実際の注文抽出（`line_items` 配列形式でのメール本文/PDF解析、製品照合、
`orders` へのUPSERT、`non_order_email`/`multi_order_suspected` 通知）は
`parse_pending_order_pdfs()` が行う。詳細は
[pdf-order-parsing.md](pdf-order-parsing.md) の「非PDF添付・添付なしメールの
本処理への統一（Issue #280）」を参照。

起票（`inserted` / `updated`）できた受注のうち `product_id` が照合できたものは、作業開始日
（未設定なら処理日 JST の翌日）を保存し、シミュ納期（`simulated_deadline`）まで自動算出する
（Issue #477）。受注担当者は一覧・詳細でシミュ納期を確認するだけでよい。詳細は
[pdf-order-parsing.md](pdf-order-parsing.md#起票後の自動シミュレーションissue-477)。

### Gmail ラベル規約

| ラベル | 意味 |
|---|---|
| `pp-pending/{テナント名}` | 処理待ち（ポーリング対象） |
| `pp-processing/{テナント名}` | 処理中（二重処理防止用） |
| `pp-done/{テナント名}` | 処理成功 |
| `pp-error/{テナント名}` | 処理失敗 |

プレフィックスは環境変数で変更可能（デフォルト: `pp-pending`, `pp-processing`, `pp-done`, `pp-error`）。

### 2段階Cronのスケジューリング設計 (#259)

メール起票パイプラインは実際には2つの独立したcronエンドポイントで構成されている。

| エンドポイント | 役割 |
|---|---|
| `GET /api/cron/gmail-poll` | メール取得・顧客解決・添付（あれば）のStorage保存を行い、`order_attachments` へのステージング保存のみ行う（Issue #280でPDF添付・非PDF添付・添付なしすべてこの経路に統一） |
| `GET /api/cron/parse-order-pdfs` | ステージング済み行（`order_attachments.parse_status='pending'`）をテキスト抽出/本文抽出・製品照合し、`orders` を実際にINSERT/UPDATE |

**設計方針（案1）: 2段目を高頻度で実行し、実行順序のズレを許容する。**

- `gmail_service.py` は「Storageへのアップロード完了 → `order_attachments` へのINSERT」の順で処理し、INSERTは単一の `.execute()` で完結する。そのため `order_attachments` に行が見える時点でPDFは必ずアップロード完了済みであり、「半端な状態」の行は存在しない
- `parse_pending_order_pdfs()` は `order_id IS NULL AND parse_status='pending'` の行のみを都度SELECTして処理するため、`gmail-poll` の実行途中で `parse-order-pdfs` が走っても、その時点までにINSERT済みの行だけが正しく処理され、未INSERTの分は `parse_status='pending'` のまま残り次回のポーリングで拾われる
- つまり2段目の実行タイミングが1段目より早くても、起きるのは**データ破損ではなく「今回処理されず次サイクルに持ち越されるだけ」の遅延**。この遅延を実用上無視できる範囲に収めるため、2段目はできるだけ高頻度（5〜15分間隔目安）にスケジュールする

**スケジューリング方式（#261で解消）**

`gmail-poll` / `parse-order-pdfs` はいずれも Vercel Cron には登録していない（Vercel Cronは無料プランで
実行回数制限があり、上記の高頻度実行（5〜15分間隔）を満たせないため）。代わりに単一の Supabase Edge
Function（`parse-order-pdfs-trigger`）が pg_cron/pg_net（Pro プランで追加コストなし）から5〜15分間隔で
呼び出され、その1回の実行の中で `gmail-poll` → `parse-order-pdfs` を順に呼び出す構成にした。上記の設計方針
（実行順序のズレを許容する）により、Edge Function内で厳密に「`gmail-poll` の完了を待ってから」実行しても、
本番運用上の周期のズレ自体は引き続き起こり得るが、それは想定内の挙動として扱う。構築手順は
[docs/infra/supabase-pgcron-parse-order-pdfs.md](../infra/supabase-pgcron-parse-order-pdfs.md) を参照。

### テナント登録（`gmail_label_tenants`）

Gmail ラベルの `{テナント名}` 部分と `tenant_id` の対応は `gmail_label_tenants` テーブルで管理する。
この登録が漏れると該当メールは `pp-error/{テナント名}` に落ちて起票されない（`tenant not found for label` エラー）。

新規テナント作成時は `backend/scripts/create_tenant.py --gmail-label <ラベル名>` で自動登録できる。
このテーブルはアプリ管理者専用の運用データであり、アプリユーザー向けAPIは設けていない。
既存テナントへの追加・変更はSupabase SQL Editorで直接行う（詳細は `docs/infra/env-setup-gmail-cron.md` Step 5）。

登録後、Gmail アカウント側で `pp-pending/{テナント名}` 等のラベルを実際に作成する作業は別途手動で必要
（`gmail_label_tenants` への登録とGmail上のラベル作成は自動連携されない）。

### 環境変数

| 変数名 | デフォルト | 説明 |
|---|---|---|
| `GMAIL_CLIENT_ID` | — | Gmail OAuth クライアント ID（必須） |
| `GMAIL_CLIENT_SECRET` | — | Gmail OAuth クライアントシークレット（必須） |
| `GMAIL_REFRESH_TOKEN` | — | Gmail OAuth リフレッシュトークン（必須） |
| `GMAIL_LABEL_PREFIX_PENDING` | `pp-pending` | 処理待ちラベルのプレフィックス |
| `GMAIL_LABEL_PREFIX_PROCESSING` | `pp-processing` | 処理中ラベルのプレフィックス |
| `GMAIL_LABEL_PREFIX_DONE` | `pp-done` | 完了ラベルのプレフィックス |
| `GMAIL_LABEL_PREFIX_ERROR` | `pp-error` | エラーラベルのプレフィックス |
| `EMAIL_EXTRACTION_MODEL` | `claude-haiku-4-5-20251001` | メール本文からの明細行(`line_items`)抽出に使用する Claude モデル |
| `MULTI_ORDER_SUSPECTED_QUANTITY_THRESHOLD` | `100000` | 自動抽出時に複数受注が1明細にマージされた疑いを検知する数量閾値（Issue #280） |
| `PRODUCT_MATCH_THRESHOLD` | `0.3` | pg_trgm 類似度の下限値 |
| `PRODUCT_MATCH_TOP_N` | `5` | 候補製品の最大表示件数 |
| `ANTHROPIC_API_KEY` | — | Claude API キー（必須） |

### 主要ファイル

| ファイル | 役割 |
|---|---|
| `backend/app/services/gmail_service.py` | Gmail ポーリングメインロジック |
| `backend/app/services/zip_attachment_service.py` | zip 添付から PDF を取り出す（Issue #724） |
| `backend/app/services/email_extraction_service.py` | Claude API によるフィールド抽出 |
| `backend/app/services/product_matching_service.py` | pg_trgm 製品名マッチング |
| `backend/app/services/customer_matching_service.py` | 送信者メールアドレスによる顧客解決・自動作成 |

### 注意事項

- `source_type === 'email'` の注文は `status='draft'` のまま起票される。`status` が
  `confirmed` に遷移するのはユーザーが `POST /orders/{id}/confirm` を実行した時のみで、
  PDF添付メール経由（`pdf_order_parsing_service.py`）でも certainty の値に関わらず
  常に `draft` で作成される。人間がレビューして確定する運用を徹底するための設計であり、
  当初これが徹底されていなかった不具合の是正については
  [pdf-order-parsing.md](pdf-order-parsing.md)（Issue #267）を参照
- 注文番号は解析できた場合のみ設定し、不明な場合は NULL のまま起票する
- `source_raw` にはメール本文全体を保存するため、個人情報の取り扱いに注意すること
- 製品マッチングが失敗した場合（候補ゼロ、またはしきい値未満）、明細はドロップされず
  `product_id=NULL`・`extracted_product_name`（抽出済み生テキスト、`TRIM()`のみ正規化）
  付きで下書きが起票される（Issue #296）。詳細は [pdf-order-parsing.md](pdf-order-parsing.md)
  を参照。なお `orders.product_candidates`（複数候補のjsonb保存）カラム自体は存在するが、
  実際の自動起票パイプラインからは未使用（デモ用シードスクリプトのみが書き込む）で
  あり、候補提示UIは本Issueのスコープ外として別Issueに切り出されている
- 担当者が下書きの `product_id` を選び直して表記ゆれを修正すると、その対応
  （`(customer_id, extracted_product_name)` → `product_id`）は別名辞書
  （`product_name_aliases`）へ自動的にフィードバックされ、以後**同じ顧客の**同じ
  表記ゆれは pg_trgm 曖昧検索より優先して即マッチする。別名は顧客単位でスコープ
  され（Issue #349）、他顧客の別名へはフォールバックしない。加えて、担当者が
  `product_id` を修正せず自動マッチのまま承認依頼（`POST /orders/{id}/request-approval`）
  を送信した場合も、その対応が `source='auto_match_unreviewed'`（未検証の推定）
  として辞書へ反映される（Issue #350）。この未検証エントリは製品マスタの
  「表記ゆれ履歴」から `president` の承認なしで付け替え・削除できる（Issue #351）。
  詳細は [product-master.md](product-master.md#別名辞書-product_name_aliases)
  および [pdf-order-parsing.md](pdf-order-parsing.md) を参照
- 顧客が特定できない場合でも `customer_id` は必ず設定される（下書き顧客の自動作成）。
  詳細は [customer-draft-auto-create.md](customer-draft-auto-create.md) を参照
- PDF添付メール経由で起票された注文は、PDF文面から抽出した顧客側の確度（確定/内示/内々示）
  を `orders.customer_certainty` に保持する。これは ProductPlanner側のワークフロー
  ステータス（`status`）とは独立した参考情報であり、UI上は別バッジとして表示される。
  詳細は [pdf-order-parsing.md](pdf-order-parsing.md) を参照

---

## 受信受注メールの処理結果一覧（Issue #357）

自動パースの結果（起票件数・スキップ/失敗理由）を確認する手段が通知ベルしかなく、
特に「パースは成功したが全明細が既存注文と重複して起票0件」のケースは通知すら
残らず（→ [pdf-order-parsing.md](pdf-order-parsing.md) の `no_order_created` 対策で解消）、
メーラーとアプリを見比べないと起票状況を追えなかった。

受信した受注メール（`order_attachments` のステージング行 = `order_id IS NULL`）を親に、
処理結果をまとめて一覧できるビューを追加した。

### API: `GET /orders/email-intake-results`

`backend/app/routers/transaction/orders/email_intake.py::list_email_intake_results`。
レスポンスは `EmailIntakeResultResponse`（`order_schema.py`）の配列（受信日時の新しい順）。

| フィールド | 内容 |
|---|---|
| `received_at` | `order_attachments.created_at`（受信＝ステージング保存日時） |
| `customer_id` / `customer_name` | ステージング行の顧客（下書き顧客含む） |
| `has_attachment` / `original_filename` / `content_type` | 添付の有無・ファイル名・MIME |
| `parse_status` | `order_attachments.parse_status`。この一覧が対象にするステージング行（`order_id IS NULL`）では実質 `pending`（未処理）/ `success`（処理済み）の2値。`failed_*` は注文に紐づく実添付行（`order_id != NULL`）側で使われる値 |
| `created_order_count` / `created_order_ids` | そのメールから**新規起票**された注文（`orders.source_attachment_id = staging.id`。`updated` は含まない） |
| `parse_log_reasons` | その attachment に紐づく `order_parse_log.reason` の一覧（`no_order_created` / `no_product_match` / `draft_conflict_skipped` 等） |
| `outcome` | 処理結果を固定した3値（`created` / `skipped` / `failed`）。下記「処理結果の観点を3値に固定する（Issue #422）」参照 |
| `needs_attention` | `outcome='created'` かつ要確認理由（`no_product_match` / `multi_order_suspected` / `invalid_quantity`）を含む |
| `empty_draft` | 読み取り不能PDF等で中身が空の下書きだけが起票された（`outcome='failed'`。`created_order_ids` に空下書きが入る） |
| `signed_url` | 元PDFの署名付きURL（`create_signed_urls` バッチ生成、60分） |
| `gmail_url` | `https://mail.google.com/mail/u/0/#all/{gmail_message_id}` |

#### 処理結果の観点を3値に固定する（Issue #422）

当初は `parse_status`（実質「未処理 / 処理済み」の2値）・`created_order_count`・`parse_log_reasons`
の3つを一覧で並べていたが、これらは直交する軸であり「`parse_status='success'`（＝処理済み）
なのにスキップ理由あり・起票0件」のように、行の結末を単一の軸で読めなかった。

`GET /orders/email-intake-results` は上記3情報から `outcome` をサーバー側で導出して返す
（フロントでの再計算は行わない）。導出は `_derive_email_intake_outcome()`
（`backend/app/routers/transaction/orders/email_intake.py`）。

| `outcome` | 判定条件（上から評価） | 運用者のアクション |
|---|---|---|
| `failed` | `parse_status='pending'`（パース未実行 / 中断）／ `parse_log_reasons` に `failed_encrypted` `failed_image` `failed_no_attachment` を含む（空の下書きが起票されても `empty_draft=true` で失敗扱い）／ 起票0件かつ `invalid_quantity` を含む | 手動起票・再送など対応必須 |
| `created` | `created_order_count >= 1` | レビューして確定（要確認理由を含めば `needs_attention=true`） |
| `skipped` | 上記いずれにも該当しない（`non_order_email` / `draft_conflict_skipped` / `downgrade_skipped` / `no_order_created` / `delivery_request`（[督促・分納依頼](#督促分割納入依頼メールの扱いissue-619)）、または理由ログなしで起票0件） | 基本対応不要 |

`order_change_suspected`（[受注と数量・注文番号の違う注文書](#受注と数量注文番号の違う注文書issue-734)）は起票の有無によらず
`needs_attention=true` にする（`EMAIL_INTAKE_ALWAYS_ATTENTION_REASONS`。他の明細を起票しない注文書でも「スキップ」に紛れさせない）。

理由文字列の分類集合（`_EMAIL_INTAKE_FAIL_REASONS` / `_EMAIL_INTAKE_ATTENTION_REASONS` /
`_EMAIL_INTAKE_SKIP_REASONS`）は同ファイルに定数化。`order_parse_log.reason` は CHECK 制約の
ない自由文字列のため、分類外の理由が来た場合は `skipped` にフォールバックしつつ
`logger.warning` を出す（新しい `reason` を足したら分類集合にも登録する）。

未確定の論点（PR で分割。Issue #422 のコメント参照）:

- **PR-1（実装済み）**: `outcome` / `needs_attention` / `empty_draft` を API に追加（非破壊）。
  `pending` は経過時間を問わず `failed`。パースキュー待ちの行が一時的に `failed` 表示に
  なり得るが、一覧は60秒ポーリングで次サイクルに `created` / `skipped` へ遷移する
- **PR-2（実装済み）**: フロントの一覧を「結果」1列（アイコン＋バッジ）に再構成。
  `parse_status` / 起票件数 / 理由 の3列を廃し、`outcome` バッジ＋従属テキストに集約
- **PR-3（任意）**: `pending` の猶予時間 / 「処理待ち」を第4状態にするか、`empty_draft` を
  `failed` とするか `created（要確認）` とするか、部分成功時の優先度

- ステージング行・顧客・注文・parse_log はいずれも「同一テナントのメンバーなら参照可」
  のRLSを持つため、閲覧者自身のユーザーJWTクライアントで取得する。`admin_client` は
  署名付きURL生成にのみ使う（既存 `GET /orders/{id}/attachments` と同じ方針）
- ルート定義は `GET /orders/{order_id}` より**前**に登録する（`email-intake-results` を
  `order_id: int` にパースしようとして422にならないようにするため）

### フロントエンド

- `frontend/src/types/order.ts`: `EmailIntakeOutcome` 型 / `EmailIntakeResult` 型
- `frontend/src/hooks/use-orders.ts`: `useEmailIntakeResults()`（60秒ポーリング）
- `frontend/src/app/orders/email-intake/page.tsx`: 一覧テーブル（Issue #422 PR-2 で再構成）。
  列は「結果 / 受信日時 / 顧客 / ファイル / 元メール・PDF」。「結果」列は `outcome`
  （`created` / `skipped` / `failed`）ごとに固定した1つのアイコン＋バッジで表示し、
  `created` は `起票 N件`、`needs_attention` の行は横に「要確認」バッジを添える。
  起票された注文リンク・理由ラベル（`REASON_LABELS`）・`empty_draft` の注意書きは
  バッジ下の従属テキストにまとめ、デフォルト表示を簡潔に保つ。`parse_status` を
  「パース成功」バッジで出す旧仕様は撤去（`outcome` が観点を1軸に固定するため）。
  「元メール・PDF」列のうち **元メール（Gmail）へのリンクは `platform_admin` にのみ表示**する
  （`useCurrentMember().role` で判定）。Gmail のアクセス権を持つのは `platform_admin` だけで、
  他ロールが開いても権限エラーになるため。PDF の署名付きURLは全メンバーに表示する
- `frontend/src/app/orders/email-intake/page.test.tsx`: Vitest + MSW のコロケーションテスト。
  矛盾していた組み合わせ（`success` ＋ `non_order_email` ＋ 起票0 → スキップ表示、
  `no_product_match` ＋ 起票1 → 起票（要確認）、`failed_encrypted` → 失敗）を固定
- `frontend/src/components/layout/app-sidebar.tsx`: 「受信メール処理結果」メニュー項目
  （`/orders/email-intake`、全メンバーに表示）
- `notification-bell.tsx` / `types/notification.ts`: `no_order_created`（「起票0件（全明細が重複）」）
  を `NotificationType` / ラベルに追加（通知ベルは Issue #621 で廃止。取り込みの結果はこの一覧と Slack 通知で見る）

---

## 処理結果の Slack 通知（Issue #574）

メール起票の処理結果を、**プラットフォーム管理者の Slack** に件数のサマリで通知する。詳細は
アプリ（受信メール処理結果 `/orders/email-intake`）で確認する前提で、Slack には件数とリンクだけを載せる
（顧客名・品名・本文は載せない）。

```
📨 メール起票（10/25 09:15）
・テナントA：起票 3通（受注 7件）／うち要確認 1通／失敗 1通
・テナントB：起票 1通（受注 1件）／処理待ちの滞留 1通
詳細 → https://<APP_BASE_URL>/orders/email-intake
```

### 仕組み

- cron `GET /api/cron/notify-email-intake-slack`（`routers/cron/notify_email_intake_slack.py`）を、
  Edge Function `parse-order-pdfs-trigger` が `parse-order-pdfs` の直後に呼ぶ。ロジックは
  `services/email_intake_slack_service.py`
- 対象は **Gmail から受信したステージング行**（`order_attachments`、`order_id IS NULL AND gmail_message_id IS NOT NULL`）。
  手入力の「メール起票」（Issue #358）は通知しない。件数は受信メール処理結果の一覧と同じくステージング行（PDF 添付ごと）単位で数える
- 分類は受信メール処理結果と同じ `derive_email_intake_outcome()`（`services/email_intake_outcome.py`）を使い、
  画面の表示と件数を一致させる。「起票」「内示のみ」「内示の記録（件数）」「うち要確認」「受注と数量・注文番号の違う注文書」「失敗」を載せ、「スキップ」は載せない（内示は Issue #722）。
  「受注と数量・注文番号の違う注文書」は `order_change_suspected` を含む行の数で、起票の有無によらない（Issue #734）
- **処理待ちの滞留**: 受信（`created_at`）から1時間（`STALLED_AFTER`）以上 `parse_status='pending'` のままの行。
  パース中の例外で `pending` のまま残った行に気づくためのもの
- 二重通知を防ぐため、`order_attachments` に通知日時を2列持つ（マイグレーション
  `20261025000000_add_order_attachments_slack_notified_at.sql`。既存の行は通知済みで埋めた）

| 列 | 意味 |
|---|---|
| `slack_notified_at` | 処理結果（起票・要確認・失敗・スキップ）を通知した日時 |
| `slack_stalled_notified_at` | 滞留を通知した日時。滞留を通知した行も、処理が終われば処理結果としてもう1回通知する |

- **送信に成功したときだけ**通知日時を書く。送信に失敗したら書かず、次回の cron でまとめて再送する
  （通知日時の書き込みが送信後に失敗した場合だけ1通重複しうる）。載せる件数が0（スキップだけ等）のときは送らずに通知済みにする
- 1回の cron で集計するのは処理結果・滞留それぞれ最大500行（残りは次回）
- httpx の例外文言には webhook URL が含まれるので、ログ・レスポンス・例外の連鎖に残さない（`SlackNotifyError` は `from None`）

### 環境変数（Render）

| 変数名 | 説明 |
|---|---|
| `SLACK_WEBHOOK_URL` | Slack の Incoming Webhook URL。未設定なら通知しない（ローカル・検証環境から送らない） |
| `APP_BASE_URL` | フロントエンドの URL（末尾スラッシュ無し）。リンクの組み立てに使う。未設定なら通知しない |

リンク先の画面はプラットフォーム管理者がそのとき選んでいるテナントのデータを表示するので、
どのテナントの件数かは本文のテナント名で判断する。

---

## 手動での「メール起票」（Issue #358）

自動パイプライン（Gmail ポーリング）に乗せられない受注メール（フォーマットが抽出に
不向き、分納スケジュール等）を、担当者が `/orders/new` から本文・添付付きで手動起票
できるようにする。自動経路（`_process_line_item`）と同じデータの持ち方
（`source_type='email'` / `source_raw` / `order_attachments` 紐付け / `source_attachment_id`
による束ね）に揃えることで、以後の受注管理・突き合わせを自動起票分と同一に扱える。

### API: `POST /orders/email-intake`（multipart/form-data）

`backend/app/routers/transaction/orders/email_intake.py::create_email_order_intake`。

| パート | 内容 |
|---|---|
| `payload` | JSON文字列。`ManualEmailIntakeRequest`（`order_schema.py`）= `{ order_no?, customer_id?, customer_certainty?, source_raw?, line_items: [{ product_id?, quantity, desired_deadline?, extracted_product_name? }] }`。`line_items` は1件以上 |
| `files` | 添付ファイル（0個以上・複数可） |

処理:

1. 添付を Supabase Storage の `order-attachments` バケットへ保存する。パスは
   `{tenant_id}/manual/{group_id}/{safe_filename}`（`group_id` は1回の起票を束ねる UUID）。
   `attachment_service.upload_manual_email_attachment()`
2. 受信メールに相当する集約行を `order_attachments` に1件 INSERT（`order_id IS NULL`、
   `source_raw` 保持、代表として先頭ファイルの `storage_path` 等を記録）。集約行の
   `parse_status` は「処理状態」を表すため、添付有無に関わらず `success`（＝処理済み）で
   入れる（自動経路は `pending`→parse後 `success`。手動起票は同期的に処理済みのため
   `success` に寄せ、`/orders/email-intake-results` の表示・処理済み判定と揃える）。
   添付なしは `storage_path=''` で表現する
3. `line_items` ごとに `orders` を作成（`source_type='email'`、`status='draft'`、
   `source_attachment_id` = 集約行id、`customer_id` / `customer_certainty` / `source_raw`
   は全明細で共有）。`order_number` は UNIQUE(tenant_id, order_number) のため先頭明細にのみ付与
4. 作成した各注文 × 各添付ファイルの数だけ `order_attachments` を INSERT。この
   **実添付行**（`order_id != NULL`）の `parse_status` は添付ありで `success`、なしで
   `failed_no_attachment`（自動経路 `_process_line_item` と同じ規約。注文詳細画面の
   表示分岐もこの値を見る）
5. 集約行の INSERT が `APIError`（RLS違反等）の場合、および明細作成の途中で失敗した
   場合は 400 を返す（後者は作成済みの注文と集約行を削除してロールバック）

- `order_attachments` は `is_tenant_member(tenant_id)` の RLS 前提のため、INSERT は
  ユーザーJWTクライアントで行う。`admin_client` は Storage 保存にのみ使う（既存方針と同じ）
- 担当者が明細に品番を指定した場合、`record_correction_if_applicable()` で表記ゆれ辞書へ
  フィードバックする（`split_order` と同じ）
- 依存に `python-multipart` を追加（`requirements.txt`）
- 自動経路（cron）と違い、起票後の自動シミュレーション（Issue #477）は行わない
  （対象外。必要なら別 Issue）。シミュ実行時に作業開始日が未設定なら JST の翌日が補完される

### フロントエンド

- `frontend/src/types/order.ts`: `ManualEmailIntakeLineItem` / `ManualEmailIntakeRequest` / `ManualEmailIntakeResponse`
- `frontend/src/hooks/use-orders.ts`: `useCreateEmailOrderIntake()`（multipart を送るため `apiClient` を使わず直接 `fetch`）
- `frontend/src/app/orders/new/page.tsx`: 冒頭に「手動フォーム / メール起票」トグルを追加。
  メール起票モードでは 注文番号（任意）・顧客（`CustomerSelector`）・メール本文（`textarea`）・
  添付アップロード（複数可）・明細行の繰り返し（`ProductSelector` + 数量 + 希望納期、追加／削除）
  を表示し、`useCreateEmailOrderIntake` で一括登録する。手動フォームモードの既存UI
  （3ステップ・シミュレーション）は変更なし

### 最初のユースケース

顧客A社の分納注文書（自動抽出不可）を、本文＋添付PDF＋複数明細でこのフォームから起票する。

---

## 実装状況

| 機能 | 状況 |
|---|:---:|
| DB: `order_number` nullable 化 | ✅ #155 |
| DB: `source_type` カラム追加 | ✅ #155 |
| DB: `source_raw` カラム追加 | ✅ #155 |
| Backend: `OrderCreate` スキーマ更新 | ✅ #155 |
| Frontend: `Order` 型更新 | ✅ #155 |
| Frontend: 注文番号フィールド任意化 | ✅ #155 |
| Frontend: メール本文折りたたみUI | ✅ #155 |
| Gmail ポーリング (`gmail_service.py`) | ✅ 実装済み |
| Claude API によるメール本文解析 (`email_extraction_service.py`) | ✅ 実装済み |
| pg_trgm 製品名マッチング (`product_matching_service.py`) | ✅ 実装済み |
| 顧客自動解決・作成 (`customer_matching_service.py`) | ✅ 実装済み |
| `seed_scenario.py` の `order_number` 部分ユニークインデックス対応 | ✅ #286 |
| 手動分割UI（`POST /orders/{id}/split`、詳細は[pdf-order-parsing.md](pdf-order-parsing.md)） | ✅ #280 |
| `gmail-poll` / `parse-order-pdfs` の高頻度スケジューリング（Supabase Edge Function + pg_cron、詳細は[supabase-pgcron-parse-order-pdfs.md](../infra/supabase-pgcron-parse-order-pdfs.md)） | ✅ #261 |
| 製品未マッチ明細のNULL product_id下書き起票（詳細は[pdf-order-parsing.md](pdf-order-parsing.md)） | ✅ #296 |
| 製品名の表記ゆれ辞書による自動補完・修正履歴管理（詳細は[pdf-order-parsing.md](pdf-order-parsing.md)、[product-master.md](product-master.md#別名辞書-product_name_aliases)） | ✅ #347 |
| 表記ゆれ辞書の顧客単位スコープ化（`customer_id` 追加、他顧客へフォールバックしない） | ✅ #349 |
| パース成功・起票0件の可視化（`no_order_created` 通知） | ✅ #357 |
| 受信受注メールの処理結果一覧（`GET /orders/email-intake-results` + `/orders/email-intake`） | ✅ #357 |
| 処理結果の観点を「起票 / スキップ / 失敗」の3値に固定（API に `outcome` 導出を追加） | ✅ #422 PR-1 |
| 一覧UIを「結果」1列（アイコン＋バッジ）に再構成 | ✅ #422 PR-2 |
| 手動での「メール起票」モード（`POST /orders/email-intake`、本文＋添付＋分納の複数明細） | ✅ #358 |
| 複数PDF添付メールの添付ごとステージング（1メール:N添付）＋ 添付収集のネスト再帰化（詳細は[pdf-order-parsing.md](pdf-order-parsing.md#複数pdf添付の分割ステージングissue-384)） | ✅ #384 |
| 束ね添付メールでのPDF単位の顧客解決（パース時に PDF 文面の企業名で `customers` を突合し、一意なら添付ごとに `customer_id` を再解決。詳細は[pdf-order-parsing.md](pdf-order-parsing.md#束ね添付での-pdf-単位の顧客解決issue-385)） | ✅ #385 |
| 画像PDF（FAX受信・スキャン）を Claude に画像として読ませて明細・発行元の会社名を抽出し起票（読み取った受注は要確認表示。詳細は[pdf-order-parsing.md](pdf-order-parsing.md#画像pdffax受信スキャンの読み取りissue-520)） | ✅ #520 |
| 社内転送者（社長）の登録。差出人で顧客を作らず、注文書の会社名・FAX番号（`customers.fax_number`）から顧客を決め、決まらなければ顧客不明（`customer_id` NULL）で起票（詳細は[internal-senders.md](internal-senders.md)） | ✅ #521 |
| 注文書からの顧客照合で、番号の表記揺れ（市内局番の括弧等）・見出しの無い番号・電話番号（`customers.phone_number`）に対応（詳細は[internal-senders.md](internal-senders.md)） | ✅ #524 |
| 自動起票時の作業開始日（JST 翌日）設定とシミュ納期の自動算出（詳細は[pdf-order-parsing.md](pdf-order-parsing.md#起票後の自動シミュレーションissue-477)） | ✅ #477 |
| 処理結果をプラットフォーム管理者の Slack に件数で通知（`GET /api/cron/notify-email-intake-slack`、[処理結果の Slack 通知](#処理結果の-slack-通知issue-574)） | ✅ #574 |
| 督促・分割納入の依頼メールを注文として起票せず、既存の受注に紐づけて記録・表示（[督促・分割納入依頼メールの扱い](#督促分割納入依頼メールの扱いissue-619)） | ✅ #619 |
| zip にまとめて届いた注文書の PDF を展開して1ファイル1行でステージング（[zip 添付の展開](#zip-添付の展開issue-724)） | ✅ #724 |

## zip 添付の展開（Issue #724）

社内の PC でメール送信時に添付を自動で zip にまとめる設定（WinZip）が有効だと、受け取った注文書の PDF が
`WinZip Compressed Attachments.zip`（`application/octet-stream`）に入って届き、本文は WinZip の定型文だけになる。
以前は zip を展開せず本文だけを読んで `non_order_email`（スキップ）にしていたため、中の注文書が1件も起票されなかった。

- Gmail の取り込み（`gmail_service._process_message()`）で、zip 添付を `zip_attachment_service.expand_zip_attachments()` で
  中の PDF に置き換えてから、直接添付された PDF と同じく**1ファイル1ステージング行**にする（#384 と同じ扱い）。
  `original_filename` は zip の中のファイル名、`content_type` は `application/pdf`。以降のパース（画像PDF の読み取り・
  発行元からの顧客照合など）は通常の PDF と同じ
- zip の判定は content-type（`application/zip` 等）か拡張子 `.zip`（WinZip は `application/octet-stream` で送る）
- zip はメールの外部入力として扱う
  - 中のファイル数（`MAX_ZIP_MEMBERS`）・1ファイル（`MAX_PDF_BYTES`）・合計（`MAX_ZIP_TOTAL_BYTES`）に上限があり、宣言値ではなく
    実際に展開したバイト数で確かめる。上限を超える zip は一部だけ取り込まず、zip ごと取り出せなかった扱いにする
  - 入れ子の zip・暗号化されたファイル・PDF 以外は取り出さない
  - 中のファイル名は `original_filename` にだけ使う（Storage のキーは `_safe_filename()` が UUID で作る。フォルダ部分は捨てる）
  - ファイル名は UTF-8 のフラグが無ければ cp932 で読む（WinZip は Shift-JIS で書く）
- PDF を取り出せなかった zip（壊れている・暗号化・上限超え・PDF が無い）は zip のまま1行にし、パースで本文からも起票できなければ
  `failed_archive` を残して受信メール処理結果で「失敗」に出す（`EMAIL_INTAKE_FAIL_REASONS`。画面のラベルは「開けないzip」）。
  PDF の添付と一緒に届いた zip が取り出せなかったときは、PDF だけを取り込みログに警告を残す
- この変更より前に `non_order_email` になった zip のメールは自動では取り込み直さない

## 督促・分割納入依頼メールの扱い（Issue #619）

納期超過の製品について、顧客から「督促」「分割納入（分納）の依頼」のメールが届く。本文に品番・数量・納期が
書かれるため、従来は新規注文として下書き起票され、納期が元の受注と違うので重複判定
（`(顧客, 製品, 希望納期)`）も止まらず二重受注になっていた。顧客注文番号も本文ハッシュの `AUTO-xxxx` で、
#599 の再送判定も効かない。

### 処理

1. メール本文の抽出（`email_extraction_service.extract_email_order_lines`）が `email_intent` も返す:
   `new_order` / `delivery_chase`（督促・納期確認）/ `split_delivery`（分納の依頼）/ `other`。
   督促と新規注文が同居するメールは `new_order`（取りこぼさない）。不正値・未指定は `new_order`。
2. `delivery_chase` / `split_delivery` のとき `_process_email_body()` は**起票せず**
   `_process_delivery_request_email()` で依頼を記録し、`order_parse_log.reason='delivery_request'`
   を残す（`email_intake_outcome` の `SKIP_REASONS`。受信結果の一覧では「スキップ」）。
   本文が言及する明細ごとに、顧客＋製品（`_resolve_product_id()`）で対象の受注を探す。
3. 対象の受注（`order_delivery_request_service.find_target_order_id()`）は `order_type='production'` かつ
   `draft` / `pending_approval` / `confirmed` / `in_progress`（下書きのまま納期超過した受注への督促があるため
   draft も含む）で `superseded_at IS NULL`。複数当たるときは希望納期が今日（JST）以前の受注が1件だけならそれ、
   それでも決まらなければ**未紐づけ**（`order_id` NULL）。顧客不明・製品不明も未紐づけ。
   メールが注文番号（明細の `line_order_no`、無ければ `document_order_no`）に触れ、同じ `customer_order_no` の受注が
   候補にあれば先にその受注へ絞る（当たる受注が無いときは絞らない）。
   **返信メールの引用部分は読まない**: 抽出のプロンプト・スキーマで、`From:` / `Sent:` / `差出人:` / `>` 以降の過去のメールの
   明細を `line_items` に含めないよう指示している（過去の督促の明細が今回の依頼として記録されるのを防ぐ）。
   注文書を送付済みの注文番号に触れて「製作予定があるので対応をお願いします」と求める返信は `delivery_chase`。
   プロンプトによる指示で、引用をコードで切り落とすことはしない（社内転送メールは本文が `From:` から始まるため）。
4. 記録先は `order_delivery_requests`（RLS: メンバーは参照・更新のみ、作成は取り込みの service role）。
   同じメールの再処理で二重に記録しないよう `(order_attachment_id, line_index)` を UNIQUE にしている。
   受注が削除されても依頼は残す（`ON DELETE SET NULL`）。**受注の納期・数量・ステータスは書き換えない**
   （納期変更はホワイトボード、送品は弥生が正典）。

### API / 画面

| | |
|---|---|
| `GET /orders/{order_id}/delivery-requests` | 受注に紐づく依頼（新しい順） |
| `GET /orders/delivery-requests?status=open` | 未対応の依頼の一覧（紐づけ済み・未紐づけの両方。受注番号・顧客名付き。Issue #622） |
| `GET /orders/delivery-requests/open-counts` | 受注ごとの未対応件数（一覧の印用。1リクエスト） |
| `PATCH /orders/delivery-requests/{id}` | `{"resolved": true/false}` で対応済み／未対応に戻す |

- 受注詳細: `OrderDeliveryRequests`（督促・分納の依頼と本文の抜粋、「対応済みにする」）。依頼が無ければ非表示
- 受注一覧の行: 未対応があれば「督促あり」バッジ
- 未紐づけの依頼は、受信メール処理結果（`/orders/email-intake`）の「督促・分納の依頼（起票せず記録）」からも確認できる

### 未対応の依頼に気づく入口（Issue #622）

- サイドバー「受注管理」の「督促・分納の依頼」（`/orders/delivery-requests`）に、未対応の件数バッジを `president` / `order_handler` にだけ出す
  （`SidebarBadgeKey` の `delivery_requests`）。バッジを出さないロールでは依頼を取得しない。注文は取得しない（注文系のバッジが無いロールでは `useOrders` も走らない）
- 一覧は紐づけ済み・未紐づけの両方を並べ、受注があれば受注詳細へのリンク、未紐づけは「未紐づけ」と表示する。
  未紐づけの顧客は依頼元の受信メール（`order_attachments.customer_id`）から引く。ここから「対応済みにする」ができる
- バッジと一覧は同じクエリ（`useOpenDeliveryRequests()`）。対応済みの切り替えは `["order-delivery-requests"]` 配下をまとめて無効化するので、
  バッジ・一覧・受注一覧の「督促あり」が更新される
### 一覧に出す依頼の中身と受注の現状（Issue #635）

- 「内容」欄は保存済みの `extracted_product_name` / `quantity` / `requested_date`（品名・数量・要望日）を構造化して出し、
  本文の抜粋（`body_snippet`）は行内の「本文の抜粋」（`<details>`、クリックで開く）に回す
- `GET /orders/delivery-requests` は紐づけ済みの依頼に受注の `order_quantity` / `desired_deadline`（DB 列は `orders.deadline_date`）/
  `confirmed_deadline` / `simulated_deadline` を付ける（受注は依頼の `order_id` をまとめて1クエリで引く。未紐づけは null。スキーマ変更なし）
- 「受注の現状」列: 希望納期と超過日数（JST の今日基準）・完成見込み（希望納期とは別に併記し基準を混ぜない）・受注数量と最終工程
  （`sequence_order` 最大）の日報の進捗。進捗は表示中の受注をまとめて `GET /daily-reports/order-progress` の1リクエストで取り
  （`useOrderProgressList()`）、進捗の行が無い受注は進捗を出さない（遅れにしない）。表示規則は `lib/delivery-request-utils.ts`
- 受信は日時に経過時間を添える。並び順は「受信の新しい順」（既定）と「超過日数の多い順」を切り替えられる（緊急度の自動判定はしない）
- **同じ顧客・受注・受信日時の行が2つ並ぶ件**: `(order_attachment_id, line_index)` の UNIQUE をすり抜ける二重記録ではなく、
  1通のメールの複数明細（明細ごとに1行）が、同じ受注に紐づき本文の抜粋も共通なので同じ行に見えていた。内容欄の品名・数量・要望日で
  見分けられる。LLM が同じ内容の明細を重複して読み取った場合は `record_delivery_requests()` が1行にまとめる

- 未紐づけの依頼を受注へ手動で紐づける操作・Slack 等の通知は対象外

### 受注と数量・注文番号の違う注文書（Issue #734）

承認依頼以降の受注と製品・希望納期が同じで、数量（または注文番号）の違う明細を含む注文書が届くことがある
（例: 注文番号 X で数量60を受注済みのところへ、別の注文番号 Y の注文書に同じ製品・同じ納期で数量40の明細がある）。
数量の変更なのか、同じ納期の追加の注文なのかは注文書だけでは決まらず、顧客に確かめるしかない。

- `upsert_order_by_dedupe_key` は `(顧客, 製品, 希望納期)` が一致した承認依頼以降の受注を守って `skipped_downgrade` を返す
  （自動処理で確定済みの受注を書き換えない。`orders_dedupe_key` が UNIQUE なので追加の注文を別の受注として起票することもできない）。
  注文番号が違うので #599 の再送判定にも当たらない。以前は `downgrade_skipped`（製品と納期だけ）を残して「スキップ」に分類され、
  注文書と受注を突き合わせないと気づけなかった
- `_process_line_item()` は `skipped_downgrade` のとき RPC が返した受注を読み、`is_order_change_suspected()`
  （`order_delivery_request_service`）が真なら `order_delivery_requests` に `kind='order_change'` で記録し、
  `order_parse_log.reason='order_change_suspected'`（detail に受注・注文書それぞれの数量と注文番号）を残す。
  判定は「生産の受注で `pending_approval` / `confirmed` / `in_progress`」かつ「数量が違う、または両方に注文番号があって違う」
  （注文番号が片方にしか無いときは番号では比べない）。それ以外は従来どおり `downgrade_skipped`
- 依頼は受注に紐づけ、注文書の注文番号を `order_delivery_requests.customer_order_no` に、要望日に明細の納期を入れる。
  重複防止は他の依頼と同じ `(order_attachment_id, line_index)`（`_process_line_items()` が明細の位置を渡す）
- **受注の数量は自動では変えない**。顧客に確かめて受注を直したら「対応済みにする」
- 画面: 「督促・分納の依頼」の一覧に種別「変更か追加か」で出し、内容欄に注文書の注文番号・数量、受注の現状欄に受注の注文番号・数量を並べる。
  受信メール処理結果では要確認になり、「顧客に確認する」リンクで一覧へ移る。Slack にも件数を出す
- 対象外: 出荷済み・完了・取消の受注との衝突、手動の下書きとの衝突（`skipped_draft_conflict`）は従来どおり

### 制約・対象外

- 分割納入の業務プロセス（出荷のみの分割）は現場判断のアドホック運用のため、記録・表示のみ。受注の分割や分納計画は扱わない
- 添付の日程表は解析しない（PDF に明細として読める表が付く督促は PDF 側の経路で起票されうる。本文の趣旨判定は本文経路のみ）
- 通知ベルは Issue #621 で廃止済み。気づく入口はサイドバーのバッジ（Issue #622）
