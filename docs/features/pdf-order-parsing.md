# 受注PDF自動パース＋複数order生成（顧客側確度対応）

[order-attachments.md](order-attachments.md) の PDF ステージング基盤（Issue #248）を前提に、
ステージングされた PDF を実際にパースし、1ファイルに含まれる複数品番・複数納期の明細を、
複数 `orders` 行として自動生成する（Issue #249）。
さらに、同一dedupeキーの既存orderが見つかった場合は数量更新を行う
upsert処理に対応する（Issue #252）。

PDF文面から抽出した確度（確定/内示/内々示）は `orders.customer_certainty` に「顧客側の
参考情報」として保存し、ProductPlanner側のワークフローステータス（`orders.status`）とは
独立に扱う。`status` は常に `draft` で作成され、`confirmed` への遷移はユーザーの確定操作
（`POST /orders/{id}/confirm`）でのみ発生する（Issue #267、詳細後述）。

修理の注文書（件名・品名に修理・補修などの作業依頼が書かれたもの）は、明細ごとに起票せず
製品を持たない修理注文（`order_type='repair'`）を1件起票する。詳細は [repair-orders.md](repair-orders.md)（Issue #493）。

---

## 背景と目的

受注PDFは「7月確定 / 8月内示 / 9月内々示」のように確度の異なる複数明細を含み、毎月更新される。
Issue #248 により PDF添付メールは `order_attachments` に `order_id=NULL` のステージング行として
保存されるようになったが、そこから実際の注文レコードを生成する処理は未実装だった。
本Issueでこのパース処理を実装し、1PDFから複数の実注文レコードを正しく起票できるようにする。

なお、当初（Issue #249/#252）は certainty をそのまま `orders.status` にマッピングしており、
確定納期・PO番号が明記された明細（certainty='confirmed'）はユーザーの確認・確定操作なしに
`status='confirmed'` として起票されてしまっていた。これは「メール/PDF転送起票は常に
draftとし、ユーザーの確定操作でのみ確定させたい」という運用意図に反するバグであり、
Issue #267 で `customer_certainty` カラムを新設して是正した。

---

## 処理フロー

新規cronエンドポイント `GET /api/cron/parse-order-pdfs`（既存 `gmail-poll` と同じBearer認証
パターン、`backend/app/routers/cron/_auth.py` の `validate_cron_secret()` を共通利用）が
`pdf_order_parsing_service.parse_pending_order_pdfs()` を呼び出す。

```
1. order_attachments WHERE parse_status='pending' AND order_id IS NULL をポーリング
2. Storage から PDF をダウンロードし、pdfplumber でテキスト抽出 (pdf_text_service.py)
   - パスワード保護 (PPAP等) で開けない → `product_id`/`quantity`/`deadline_date` が
     すべて `NULL` の下書き order を1件起票し、対応する `order_attachments` 行の
     `parse_status='failed_encrypted'` とする（Issue #304、詳細後述）
   - テキストが1文字も取れない (画像PDF等) → PDF のまま Claude に画像として読ませて
     明細・発行元の会社名を抽出し、明細ごとに起票する（Issue #520、詳細後述）。
     それでも明細が取れない場合のみ、同様に下書き order を1件起票し
     `parse_status='failed_image'` とする（Issue #304）
   - テキスト抽出成功時、続けて **PDF文面から顧客を解決し直す**
     (`customer_matching_service.match_customer_by_pdf_text`、Issue #385)。
     束ね添付メール（1通にN顧客の注文書PDF）では全ステージング行がメール単位で
     解決した同じ `customer_id` を持つため、`customers.name` / `customers.alias` を
     法人格・記号・空白を無視して正規化し、抽出テキストに部分一致する顧客が
     **一意に定まった場合のみ** その添付の `customer_id` を上書きする
     （上書き値は「PDF明細から起票する order」にだけ適用し、メール本文へ
     フォールバックする経路ではメール単位の `customer_id` を維持する。後述）。
     0件・複数件（判定不能）はメール単位の `customer_id` のまま
     （解決できないPDFは「不明な顧客」下書きに紐づく: Issue #263 の挙動を踏襲）。
     新規の下書き顧客はここでは作らない（作成はメール単位で1回のまま）
3. 抽出成功時、Claude 構造化出力 (`output_config.format`, pdf_order_extraction_service.py) で明細行の配列を取得
   { product_name_raw, product_number_raw, quantity, delivery_date, certainty }
   - 顧客固有の抽出プロンプト断片（`customers.order_extraction_prompt`）は、
     PDF明細抽出時は上記で解決し直した `customer_id`、本文フォールバック時は
     メール単位の `customer_id` から引く（Issue #385）
4. 明細ごとに (pdf_order_parsing_service._process_line_item):
   a. 製品照合は3段階のフォールバックで行う:
      1. `products.code` の完全一致 (match_product_by_code)
      2. `products.name` に対する品番文字列 (product_number_raw) でのpg_trgm検索
         （`code` 列が未整備で、`name` 列に品番文字列が入っているテナントに対応）
      3. `products.name` に対する品名文字列 (product_name_raw) でのpg_trgm検索
      4. その顧客が過去に注文した製品の品番が、品名・品番に語として含まれるか
         （画像PDFで品番が品名に埋もれた明細のため。Issue #599、後述）
      - `match_products` の自動確定条件は「候補が1件だけ」ではなく、
        「最上位候補のスコアが `PRODUCT_MATCH_AUTO_CONFIRM_THRESHOLD` 以上、かつ
        次点候補とのスコア差が `PRODUCT_MATCH_AUTO_CONFIRM_MARGIN` 以上」。
        品番は1文字違いで別製品を指すことがあり（例: `25760-63C-...` と
        実在する `22760-63C-...` は pg_trgm 上高い類似度になる）、
        「候補1件のみ」は自動確定の根拠として弱いため
   b. すべて失敗した場合: `order_parse_log` に `reason='no_product_match'` で記録した上で、
      明細をドロップせず `product_id=NULL`・`extracted_product_name=<抽出生テキスト>` で
      下書きを起票する（Issue #296、詳細後述）
   b'. 顧客注文番号が一致する承認依頼以降の受注があれば「再送」とみなし、起票せず
      既存の受注にPDFを添付する（`reason='resent_document'`。Issue #599、後述）
   c. certainty はそのまま orders.customer_certainty に保存する（confirmed/forecast/
      forecast_tentative）。orders.status には反映しない（Issue #267）。
      許容値外・未指定の場合は NULL（確度不明）で保存する（Issue #474、詳細後述）
   d. customer_id は、手順2でPDF文面から解決し直した値（解決できなければ
      ステージング行の値）を明細共通で使う（Issue #385）
   e. SQL RPC upsert_order_by_dedupe_key で orders に INSERT/UPDATE。INSERT時は
      customer_certainty の値に関わらず常に status='draft' で作成する。
      (tenant_id, customer_id, product_id, deadline_date) の重複時は既存orderの
      customer_certainty昇格・数量更新を試み、`action` (inserted/updated/skipped_downgrade/
      skipped_no_change/skipped_draft_conflict) に応じて分岐する（Issue #252/#267、詳細後述）
   f. `inserted`/`updated` の場合、対応する order_attachments 行を追加INSERT
      (order_id 設定済み、storage_path はステージング行と同一、parse_status='success')
      → 既存の `/orders/{order_id}/attachments` エンドポイント・UIがそのまま流用できる
   g. `inserted` の場合のみ、同一 (tenant_id, customer_id, product_id) で異なる
      deadline_date を持つ未来日付の forecast/forecast_tentative レコードに
      `superseded_at = now()` をセットする（`_mark_superseded_orders`、Issue #252）
   h. `inserted`/`updated` かつ `product_id` ありの場合、作業開始日（未設定なら処理日 JST の翌日）を
      起点にシミュ納期まで自動算出する（`auto_simulate_intake_order`、Issue #477。後述）
5. 処理後、ステージング行自体の parse_status を更新する
   (テキスト抽出・Claude抽出が完走すれば、生成された order 数によらず 'success' とする。
   0件生成となるケース＝全明細が重複/照合失敗＝も、パース処理自体は正常に完了しているため。
   個々の失敗理由は order_parse_log 側で追跡する)
```

### メール本文からの複数明細抽出への統一（Issue #280）

「1メール = 1受注」前提が崩れているケース（1通に部品番号ごとの複数月分の内示数量が
表形式で含まれる等）が報告され（Issue #280）、メール本文からの抽出も PDF と同じ
`line_items` 配列形式に統一した。

- `email_extraction_service.extract_email_order_lines(body)` が
  `product_name_raw`/`product_number_raw`/`quantity`/`delivery_date`/`certainty` を
  持つ明細の配列を返す（`pdf_order_extraction_service.extract_order_lines()` と
  同じスキーマ・`EMAIL_EXTRACTION_MODEL` を使用）。単一スカラー値のみ返す旧
  `extract_email_fields()` は廃止した
- `pdf_order_parsing_service._process_email_body()`（旧 `_fallback_to_body_extraction`）が
  この配列を明細ごとに既存の `_process_line_item()` に渡すため、1通のメールから
  複数の `orders` 行を正しく生成できる。製品照合・`upsert_order_by_dedupe_key` による
  dedupe・`order_attachments` 紐付けは PDF由来の明細処理と完全に同じ経路を通る
- 明細が1件も抽出できなかった場合は、従来通り order を作成せず `non_order_email` として
  `order_parse_log` に記録するだけにする（受信メール処理結果の「スキップ」）

`_process_email_body()` は以下の2つのケースで呼ばれる共通経路になっている:

1. PDFに明細が1件も無かった場合のフォールバック（Issue #278）
2. 非PDF添付・添付なしメールの本処理（Issue #280、後述）

### 非PDF添付・添付なしメールの本処理への統一（Issue #280）

従来、非PDF添付・添付なしメールは `gmail_service.py` 内で単一フィールド抽出→即座に
`orders` を1件直接INSERTする独立した経路を持っていた（PDF添付メールのみ
`order_attachments` へのステージング保存＋非同期パースだった）。この経路は
「1メール1受注」前提のままで Issue #280 の対象外だったため、PDF添付メールと同じ
ステージング＋非同期パース経路に統一した。

- `gmail_service._process_message()` は PDF・非PDF添付・添付なしのいずれであっても、
  顧客解決後に `order_attachments` へ `order_id=NULL` のステージング行を1件INSERTする
  だけになった（添付が無い場合は `storage_path=""`）。`orders` への直接INSERTは行わない
- `pdf_order_parsing_service._parse_one()` はステージング行の `content_type` が
  `application/pdf` かつ `storage_path` がある場合のみPDFテキスト抽出を行い、それ以外
  （非PDF添付・添付なし）は `_process_email_body()` へ直接ルーティングする
- 添付ファイル本体が無いソースから生成された `orders` の `order_attachments` 行は、
  フロントエンドの表示分岐（`parse_status === 'failed_no_attachment'`）と合わせるため
  `parse_status='failed_no_attachment'` で作成する（`storage_path` が空か否かで判定）
- これにより添付ファイルは常に「1ソースにつき1回」だけ Storage に保存される
  （非PDF添付を複数明細に分割してもファイル本体は複製しない）

### 受注ソースの「1ソース:N受注」モデル（Issue #280）

`orders.source_attachment_id`（`order_attachments.id` への nullable FK）を追加し、
1つの `order_attachments` ステージング行（1ソース）に対してN件の `orders` を
紐づけられるようにした。

- `upsert_order_by_dedupe_key` RPC に `p_source_attachment_id` パラメータを追加し、
  新規INSERT時にのみ設定する（既存行のUPDATE時は最初に作成したソースを保ったまま
  変更しない）
- 既存データは以下の方針でバックフィル済み（`20260706000000_add_orders_source_attachment_id.sql`）:
  - PDF由来: ステージング行（`order_id IS NULL`）と、そこから生成された各 `orders` に
    紐づく `order_attachments` 行（`storage_path` を複製したもの）を対応付けて設定
  - 非PDF添付・添付なしメール由来: 専用のステージング行が存在しないため、その
    `orders` に紐づく `order_attachments` 行自身を自己参照的な「ソース」として設定
- 手動分割UI（誤って1件にマージされた下書きから同じ `source_attachment_id` を
  参照するN件の下書きを生成する機能）は `POST /orders/{order_id}/split` として実装済み。
  詳細は本ファイル末尾の「手動分割UI（Issue #280 Phase3）」を参照

### 複数PDF添付の分割ステージング（Issue #384）

社長（社内の共通メールアカウント）が、FAX / セキュアファイル共有サイト由来の
受注PDFを **複数顧客ぶんまとめて1通のメールに添付** して転送する運用がある。

- 以前の `gmail_service._process_message()` は「1メール1添付」前提で、最初の
  `application/pdf` 添付（無ければ先頭の添付）1件だけを Storage 保存・ステージング
  していたため、2つ目以降のPDFは Storage にも `order_attachments` にも残らず、
  通知もされないまま **サイレントに起票漏れ** していた
- Issue #384 で、PDF添付が複数ある場合は **添付ごとに Storage 保存 + `order_attachments`
  ステージング行を1件ずつ INSERT** するよう変更（`_insert_staging_row()`）。以降は
  各ステージング行が独立して `parse_pending_order_pdfs()` に拾われ、それぞれ
  「1ソース:N受注」モデルで処理される
- あわせて `_get_attachments()` を **ネストした `parts` の再帰探索** に変更
  （転送メールが `message/rfc822` として添付される等、添付が2階層目以降に現れる
  構造で1つも取得できなかった問題への防御。本文抽出の `_find_part_data` と同じ理由）
- PDFが1件も無いメール（非PDF添付のみ・添付なし）は従来どおり単一ステージング行
- **ステージング時の顧客解決は引き続きメール単位で1回**（`gmail_service._process_message()`）。
  束ね添付では全ステージング行がこの同じ `customer_id`（社長の実 From ヘッダー由来 or
  「不明な顧客」下書き）を持つ。各PDFを正しい顧客へ紐づけ直す処理は
  **パース時（`parse_pending_order_pdfs`）に移した**（Issue #385、次項）

### 束ね添付での PDF 単位の顧客解決（Issue #385）

束ね添付メール（#384）は「1メールの中に複数顧客の注文書PDF」が入るため、
メール単位で1回だけ解決した `customer_id` を全PDFに使うと、各PDF（＝各顧客）の
受注がすべて同じ（多くの場合は誤った）顧客に起票されてしまう。

- **解決タイミング**: ステージング行の `customer_id` は変えず（`gmail_service` 側は
  無改修）、`pdf_order_parsing_service._parse_one()` が **PDFテキスト抽出後・
  Claude明細抽出前** に顧客を解決し直す。`order_attachments.customer_id` は
  nullable のままで、`_require_customer_id()`（NULL を不整合として弾く）とも整合する
  （NULL にはしない）
- **解決ロジック**: `customer_matching_service.match_customer_by_pdf_text(db, tenant_id, pdf_text)`。
  メールアドレスはPDF文面から安定して取れないため、既存の email 突合とは別経路で
  **企業名のみ**で突合する:
  - `customers.name` / `customers.alias` と PDF テキストの双方を
    `_normalize_company_name()` で正規化する。まず **NFKC 正規化**で全角/半角・
    互換文字を統一（`ＡＢＣ`→`ABC`、`㈱`→`(株)`、全角数字→半角、半角カナ→全角カナ）し、
    その上で `株式会社`・`(株)` 等の法人格、空白・中黒・ハイフン等の区切りを除去して
    英字を小文字化する。DB 側が半角・PDF側が全角（またはその逆）でも一致させるため
  - 正規化後の顧客名が正規化後のPDFテキストに **部分一致** する顧客を集め、
    **ちょうど1件**なら採用。0件（該当なし）・複数件（判定不能）は `None`
  - 正規化後2文字以下の顧客名は誤マッチしやすいため突合対象から除外
    （`_MIN_COMPANY_CORE_LEN`）
  - cron は管理者クライアント（RLSバイパス）で走るため `tenant_id` で明示的に絞る
- **フォールバック**: 解決できなければステージング行の `customer_id`（メール単位で
  解決済み。「不明な顧客」下書きを含む）をそのまま使う → 解決できないPDFは
  従来どおり下書き顧客に紐づく（#263 の挙動を踏襲）
- **再解決の適用範囲は「PDF明細から起票する order」に限定する**。`_parse_one()` は
  再解決した `customer_id` を反映した `pdf_row` を別に持ち、`_process_line_item()` へは
  これを渡す。PDFから明細が0件で **メール本文へフォールバックする経路**
  （`_process_email_body()`、Issue #278）は、本文がメール全体の内容であり特定PDFの
  顧客に帰属しないため、**元の row（メール単位の `customer_id`）** で処理する
  （PDF文面由来の顧客解決を本文由来の受注へ波及させない）
- **顧客固有プロンプト**: PDF明細抽出時は再解決後の `customer_id`、本文フォールバック時は
  メール単位の `customer_id` で `_get_customer_extraction_prompt()` を引く
- **下書き顧客の新規作成はしない**: 既存顧客への突合のみ。`customer_draft_created`
  通知は従来どおりメール単位で1回（`gmail_service`）
- **既存経路への影響なし**: 単一PDF添付・非PDF添付・添付なしメールは、解決結果が
  一意に定まらなければメール単位の `customer_id` のまま。テキスト抽出に失敗した
  PDF（暗号化・画像）も文面が無いため再解決せずメール単位の値を使う（挙動不変）
- 実装: `backend/app/services/customer_matching_service.py`（`match_customer_by_pdf_text`）、
  `backend/app/services/pdf_order_parsing_service.py`（`_parse_one`）、
  テスト: `__tests__/unit/services/test_customer_matching_service.py::TestMatchCustomerByPdfText`、
  `test_pdf_order_parsing_service.py::TestPerPdfCustomerResolution`

### 複数受注の疑いの検知（Issue #280）

`line_items` 配列形式への統一により「1通のメールに複数月分の数量が含まれる」
ケースの多くは正しく複数明細として抽出されるようになったが、それでも1明細に
複数月分がマージされてしまうケースに備え、粗いヒューリスティックによる検知を
`_process_line_item()` に追加した。

- 1明細の `quantity` が `MULTI_ORDER_SUSPECTED_QUANTITY_THRESHOLD`（デフォルト
  100,000）を超える場合、`order_parse_log` に `reason='multi_order_suspected'` で
  記録する（受信メール処理結果の「要確認」と Slack 通知に出る。通知ベルは Issue #621 で廃止）
- あくまで情報提供目的であり、order自体の作成はブロックしない
- 閾値・条件は本番データの精度を見ながら調整する前提（Issue #280 未解決の論点）

また、`quantity` が本来の抽出スキーマ（`int | null`）から外れた想定外の型で
返ってきた場合（スキーマ変更・抽出結果の崩れ等への防御）は、不整合な `orders`
行を作らないよう `reason='invalid_quantity'` で `order_parse_log` に記録した上で
その明細をスキップする（PRレビュー指摘対応）。

### なぜ postgrest-py の `on_conflict` を使わないか

supabase-py（postgrest-py）の `.insert(..., on_conflict=...)` は単純なマージ用であり、
「顧客側の確度は昇格のみ許可・数量は差分があれば更新・ユーザーが確定/完了/キャンセルした
注文や手動下書きは対象外」といった条件付きロジックは表現できない。そのため SQL RPC 関数
`upsert_order_by_dedupe_key`（`orders%ROWTYPE` を `FOR UPDATE` で取得し、優先順位判定して
INSERT/UPDATEを分岐）を実装し、`action` で結果を返している。

### 既存orderのupsert処理（Issue #252、Issue #267で customer_certainty 対応）

`upsert_order_by_dedupe_key` は `(tenant_id, customer_id, product_id, deadline_date)` の
dedupeキーに一致する既存orderが見つかった場合、以下のルールで判定する。

- **INSERT時は customer_certainty の値に関わらず常に `status='draft'` で作成する**。
  `status='confirmed'` へはユーザーの確定操作（`POST /orders/{id}/confirm`）でのみ遷移する
- 既存orderの `status` が `confirmed`/`completed`/`canceled`（ユーザーが確定・完了させた、
  またはキャンセルした注文）の場合は常に `skipped_downgrade`。PDF自動処理からは一切
  変更しない
- 既存orderの `status='draft'` かつ `source_type='manual'`（手動下書き）の場合は
  優先順位判定に入れず、常に `skipped_draft_conflict` としてコンフリクト記録のみ行う
  （PDF自動処理で意図せず上書きされないようにするため）
- それ以外（`status='draft'` かつ `source_type != 'manual'` = メール/PDF起票の確認待ち
  draft）の場合のみ、`customer_certainty` の優先順位（数値が大きいほど確度が高い）で
  判定する: `forecast_tentative(0) < forecast(1) < confirmed(2)`。
  既存 > 新規（格下げ）の場合は更新しない（`skipped_downgrade`）。
  既存の `customer_certainty` が NULL（確度不明）の場合は最低優先度（-1）扱いで、
  確度が判明した取り込みで上書きされる。新規が NULL の場合は常に `skipped_downgrade`
  （確度不明の情報で既存行を上書きしない。Issue #474）
- 優先順位が同じかつ数量も一致する場合は完全重複とみなし `skipped_no_change`
  （この場合のみ `order_parse_log` への記録なし）
- それ以外（昇格 or 同確度での数量差分）は `customer_certainty`/`quantity`/`source_*`/
  `extracted_product_name` を更新し `updated` を返す（**`status` は `draft` のまま
  変更しない**）

`_process_line_item` は `action` に応じて分岐する:

| action                    | order_attachments追加 | order_parse_log | 自動シミュ（Issue #477） |
|---------------------------|:---:|---|:---:|
| `inserted`                | ○ | なし | ○（`product_id` ありのみ） |
| `updated`                 | ○ | なし | ○（`product_id` ありのみ。再シミュ） |
| `skipped_downgrade`       | - | `reason='downgrade_skipped'` | - |
| `skipped_draft_conflict`  | - | `reason='draft_conflict_skipped'` | - |
| `skipped_no_change`       | - | なし（※下記 Issue #357 の attachment 単位フォールバックを除く） | - |

#### パース成功・起票0件の可視化（Issue #357）

自動抽出は成功したのに、全明細が既存の内示注文と同一キー・同確度・同数量で
`skipped_no_change` になると、`_process_line_item` が黙って `False` を返すだけで
`order_parse_log` が残らず、`order_attachments.parse_status='success'`
だけが記録されていた。運用側はメーラーとアプリを見比べない限り「起票0件」に
気づけず、`parse_status='success'` のため cron の再処理対象からも外れる。

対策として `_parse_one` の末尾（`parse_status='success'` 更新の直前）で
`_log_if_no_order_created(db, row, created_count)` を呼ぶ（Issue #621 で通知ベルを廃止するまでは
`_notify_if_no_order_created()` で、通知も記録していた）。

- `created_count == 0` かつ、その attachment に紐づく `order_parse_log` が1件も無い場合のみ、
  `reason='no_order_created'` の parse_log を記録する
- `non_order_email` / `no_product_match` / `invalid_quantity` / `downgrade_skipped` /
  `draft_conflict_skipped` など、既に別の理由で parse_log が残っているケースは二重に
  記録しない（既存 parse_log の有無で判定）
- `parse_status` は `success` のまま（無限再処理を避ける）。可視化は
  [受信メール処理結果一覧](email-order-intake.md#受信受注メールの処理結果一覧issue-357) で行う

`deadline_date` はdedupeキーの一部のため、内示の納期が翌月にずれるようなケースは
既存の仕組みでは別レコードとして新規INSERTされる（旧レコードは残り続ける）。これは
現時点で正式な引き継ぎ機能としては対応しないが、旧 `forecast`/`forecast_tentative`
レコード（`status='draft'` かつ `customer_certainty IN ('forecast', 'forecast_tentative')`
のもの）が一覧に溜まり続けないよう、`inserted` の都度 `_mark_superseded_orders` で
同一 `(tenant_id, customer_id, product_id)` の異なる未来日付レコードに
`superseded_at = now()` をセットし、注文一覧 (`OrderRepository.get_all`) から除外する。
ユーザーが確定済み（`status='confirmed'`）の注文はこのフィルタ対象外のため supersede
されない。`customer_certainty IS NULL`（確度不明。Issue #474）の行も対象外で、自動では
supersede されない。確度が判定できていない行を「旧内示」と断定して一覧から消すと
取りこぼしになるため、受注担当者が内容を確認して手動で整理する前提とする。

### 起票後の自動シミュレーション（Issue #477）

自動起票された下書きごとに受注担当者が「シミュレーション実行」ボタンを押す手間をなくすため、
`_process_line_item()` は `inserted` / `updated` の受注（`product_id` あり）に対して
`order_simulation_service.auto_simulate_intake_order(db, tenant_id, order_id)` を呼ぶ。

- 受注の `scheduling_start_date` が NULL なら **処理日（JST）の翌日（暦日）** を保存し、
  `scheduling_start_date_auto = true` を立てる。既に値が入っている場合（`updated` で既存 draft に
  手動設定済み等）は上書きしない。翌日が土日祝でも暦日のまま保存し、稼働日への繰り上げは
  スケジューラのカレンダーロジックに任せる
- その作業開始日を起点に `schedule_order(dry_run=True)` を実行し、`simulated_deadline` と
  `is_scheduled = true` を**作業開始日と同一 UPDATE で**保存する。手動シミュ
  （`POST /orders/{id}/simulate`）と同じ `simulate_and_persist()` を使うので結果は一致する
- `updated`（数量変更等）でも再シミュするため、RPC の `updated` が `simulated_deadline` を
  クリアしない問題（古いシミュ納期が残る）も解消される。RPC `upsert_order_by_dedupe_key` は変更していない
- `skipped_*` は対象外のため、cron を再実行しても二重計算は起きない（冪等）
- 対象外・失敗時はベストエフォート（**起票件数・`parse_status` に影響させない**）:
  - `product_id IS NULL`（製品未照合、`_process_unreadable_pdf()` 経由を含む）はシミュせず、作業開始日も
    設定しない（紐付け後の手動シミュで補完される）
  - 工程未登録（`RoutingUnconfirmedError(no_routing=True)`）・工程所要時間不正
    （`InvalidRoutingDurationError`）は `logger.warning`、その他の例外は `logger.exception` を残してスキップ
  - 工程が未確定（`is_confirmed=false`）でも `dry_run=True` のシミュは実行できるため対象に含める
- cron は admin クライアント（RLS バイパス）で動く。受注の SELECT / UPDATE は `.eq("tenant_id", tenant_id)`
  で明示的に絞り込み、スケジューラ内のクエリ（工程・設備グループメンバー・設備スケジュール・
  スケジューリング設定）は受注の `product_id` に紐づく工程・設備 ID、または `tenant_id` で絞り込まれるため
  他テナントのデータは参照しない
- 明細ごとにシミュ分の DB クエリが増えるため（1回の cron は最大 `PARSE_ORDER_PDFS_BATCH_LIMIT` 件の添付。
  Issue #425）、`auto_simulate: order_id=... simulated in N.NNs` を INFO ログに出して処理時間を追えるようにしている
- 自動補完した作業開始日が承認時点で過去日になっていたら、承認時に承認日（JST）の翌日へ繰り上げる
  （[simulation-engine.md](simulation-engine.md) の `POST /orders/{order_id}/confirm` 参照）

### 製品未マッチ明細のNULL product_id下書き起票（Issue #296）

以前は品番・品名のいずれの照合にも失敗した明細は `order_parse_log` に
`reason='no_product_match'` で記録するのみで、明細自体（`orders`行）を生成せず
ドロップしていた。1通のメールに複数明細が含まれる場合、一部の製品名がマッチしな
かっただけで当該明細の情報が失われる問題があったため、`product_id=NULL` の状態で
下書きを起票するよう変更した。

- `_process_line_item` は `product_id` が解決できなかった場合も `order_parse_log`
  への記録は従来どおり行った上で、処理を継続して
  `upsert_order_by_dedupe_key` RPCを呼ぶ（以前はここで処理を打ち切っていた）
- `extracted_product_name`（`orders.product_id` が NULL のときのフォールバック表示・
  重複判定に使う抽出済み生テキスト）は `TRIM()` のみ正規化する。全角/半角統一や
  記号除去等の高度な正規化は行わない（表記ゆれによる取りこぼし＝重複下書きの
  増加は許容し、情報が失われるわけではないため実運用データを見てから要否を
  判断する、というインクリメンタルな方針を採る）
- 同一メール内の他の明細がマッチ成功している場合、それらは通常どおり処理され、
  未マッチの明細の存在によってブロックされない（1明細=1order行の設計のため
  明細間の依存が元々ない）
- `product_id=NULL` の明細に対して `_mark_superseded_orders`（旧内示レコードの
  無効化）は呼ばない。どの製品の内示を無効化すべきか判断できないため

### PDF自体が読めない場合の下書き起票（Issue #304）

暗号化PDF・画像PDF等でテキスト抽出自体に失敗した場合、以前は `order_attachments` の
`parse_status` を更新し通知するだけで `orders` 行を一切作成せず処理を打ち切っていた。
ユーザーが内容を確認・手動修正する起点が無くなってしまうため、Issue #296（製品未マッチ
時の `product_id=NULL` 下書き起票）と同じ設計方針をテキスト抽出失敗ケースにも適用した。

- `pdf_order_parsing_service._process_unreadable_pdf()` が、`product_id`・`quantity`・
  `deadline_date` をすべて `NULL`、`customer_certainty=NULL`（確度不明）として
  `upsert_order_by_dedupe_key` RPCを呼び、下書き order を1件起票する
  （当初は `'forecast_tentative'` 固定だったが、内々示と誤認されるため Issue #474 で
  NULL に変更。変更前に起票済みのデータは是正していない）
- `customer_id` はステージング行作成時（`gmail_service.py` → `resolve_or_create_customer`）
  に既に解決済みの値をそのまま使う。送信元メールアドレスから顧客を特定できない場合も
  「不明な顧客 (YYYY-MM-DD HH:MM)」のプレースホルダー顧客が自動作成されているため、
  `customer_id` が `NULL` になることはない（[customer-draft-auto-create.md](customer-draft-auto-create.md)）
- `product_id` と `deadline_date` が共に `NULL` の場合、`upsert_order_by_dedupe_key` は
  重複判定に使える情報が無いため常に新規行としてINSERTする（Issue #296で追加された分岐、
  `20260712000000_add_orders_dedupe_key_unmatched_product.sql`）。そのため複数の
  解析失敗PDFが同一顧客から届いても、既存の下書きと誤って統合されることはない
- 生成した order に対応する `order_attachments` 行（`order_id` 設定済み）を追加INSERTし、
  `parse_status` にはテキスト抽出失敗理由（`failed_encrypted`/`failed_image`）をそのまま
  引き継ぐ。ステージング行自体（`order_id IS NULL` の元の行）は処理完了として
  `parse_status='success'` に更新する（Claude抽出まで到達したかどうかに関わらず、
  パース処理自体は正常完了とみなす既存方針を踏襲）
- `order_parse_log` への記録は従来どおり行う（`reason` に `failed_encrypted`/`failed_image` を使用）

### 画像PDF（FAX受信・スキャン）の読み取り（Issue #520）

FAX で受けた注文書や、ファイル共有システムで受領したスキャンの注文書は、社長（社内の
共通メールアカウント）が件名・本文なしで PDF を添付して転送してくる。中身が画像のため
pdfplumber ではテキストが1文字も取れず（`failed_image`）、本文も空なので本文フォールバック
（Issue #278）も効かない。以前は空の下書きを1件作るだけで、担当者が全項目を手入力していた。

- `pdf_order_parsing_service._process_image_pdf()` が、`failed_image` の PDF を
  `pdf_order_extraction_service.extract_order_lines_from_pdf()` に渡す。PDF を
  `document` ブロック（base64）で Claude に送り、ページを画像として読ませる。
  抽出スキーマはテキストPDFの `_EXTRACT_SCHEMA` に発行元の会社名
  （`issuer_company_name`。宛先＝自社ではなく発注元）を足した `_IMAGE_EXTRACT_SCHEMA`
- 抽出した明細はテキストPDFと同じ `_process_line_item()` に流す（製品照合・
  `upsert_order_by_dedupe_key`・supersede・自動シミュは共通）
- **顧客の付け直し**: `issuer_company_name` を `match_customer_by_pdf_text()` に渡し、
  #385 と同じ照合（正規化した `customers.name` / `alias` の部分一致、一意の場合のみ）を行う。
  社長からの転送ではメール単位の `customer_id` は社長のアドレスから解決された値なので、
  付け直せないと誤った顧客で起票される。社内転送者からのメールではメール単位の `customer_id` は
  NULL（顧客不明）になり、モデルが読み取った発行元の FAX・電話番号（`issuer_fax_number` /
  `issuer_phone_number`）でも照合する（Issue #521 / #524、[internal-senders.md](internal-senders.md)）
- **顧客固有の抽出指示**: 1回目はメール単位の顧客の指示で読む。付け直した顧客に別の
  指示があれば、その指示でもう一度読み、明細が取れればそちらを採用する（テキストPDFが
  付け直し後の顧客の指示で抽出しているのと揃えるため。API 呼び出しが増えるのはこの場合だけ）
- **注文番号の自動採番**: 文面テキストが無いので、`_generate_auto_customer_order_no()` には
  PDF の中身の SHA-256 を渡す（同じファイルを再パースしても同じ番号）
- **要確認の表示**: FAX は 6/8・1/7 等の読み違いが起きうる。起票した受注の
  `order_attachments` 行は `parse_status='success_image'`（マイグレーション
  `20261011000000_add_order_attachments_success_image_status.sql` で CHECK に追加）とし、
  受注詳細・参照元メールパネルで「数量・納期を元ファイルと照合してください」と出す。
  ステージング行には `order_parse_log.reason='image_extracted'` を残し、受信結果一覧
  （`/orders/email-intake`）では「起票＋要確認」になる（`_EMAIL_INTAKE_ATTENTION_REASONS`）。
  `image_extracted` は起票が1件以上のときだけ残す（0件のときに残すと
  `_log_if_no_order_created()` の「既にログがある」判定を満たして `no_order_created` が出なくなる）
- **失敗時の扱い**:

  | 状況 | 扱い |
  |---|---|
  | 明細が0件・拒否（`stop_reason='refusal'`）・出力打ち切り（`max_tokens`） | 従来どおり空の下書き＋`failed_image`（`_process_unreadable_pdf()`） |
  | API が文書を受け付けない（400 / 413 / 422 → `PdfDocumentRejectedError`） | 同上 |
  | レート制限・5xx・接続エラー・認証エラー | 例外をそのまま送出し、ステージング行を `pending` のまま残す（次回の cron で再処理。テキストPDFの抽出失敗と同じ） |

- **モデル**: `PDF_IMAGE_EXTRACTION_MODEL`（既定 `claude-opus-5-5`）。FAX の画質を考慮し、
  テキストPDFの `PDF_EXTRACTION_MODEL` とは別に設定できるようにした。PDF のサイズ・ページ数は
  `extract_text()` の上限（20MB / 50ページ）を通過したものだけが届くので、API の上限
  （リクエスト 32MB）に収まる
- **スコープ外**: 画像ファイル（JPEG/TIFF）の添付（FAX は PDF で届くことを確認済み）、
  パスワード付きPDF（`failed_encrypted`）

### 確度を判定できなかった受注の扱い（Issue #474）

以下の2経路では顧客側の確度を判定できないため、`orders.customer_certainty` を NULL
（手動起票と同じ「確度情報なし」）で保存する。新しい値（`unknown` 等）は追加しておらず、
CHECK 制約・型定義・RPC の変更は無い。

1. PDFのテキスト抽出失敗（`_process_unreadable_pdf`、暗号化PDF・画像PDF等）で起票する下書き
2. 抽出結果の `certainty` が `confirmed`/`forecast`/`forecast_tentative` 以外、または未指定の明細
   （`_process_line_item`）。抽出ツールスキーマ（`pdf_order_extraction_service.py` /
   `email_extraction_service.py`）は `certainty` を3値の enum・必須で制約しているため、
   通常この経路に入るのはスキーマ変更・出力の揺れ等の防御的なケースのみ

以前はどちらも最も確度が低い `forecast_tentative`（内々示）にフォールバックしていたが、
受注担当者が「顧客から内々示が来ている」と誤認するため NULL に変更した。

- `upsert_order_by_dedupe_key`: 新規 NULL は既存の自動起票 draft と衝突すると
  `skipped_downgrade`（上書きしない）、既存 NULL は確度が判明した取り込みで `updated`
  （integration テスト `TestUnknownCustomerCertainty` で担保）
- `_mark_superseded_orders`: NULL の行は supersede 対象外（前述）
- 受注詳細（`orders/[id]/page.tsx`）の「顧客側の確度」は常に表示し、NULL のときは
  muted な「－」を表示する（`components/orders/customer-certainty-value.tsx`）。
  手動起票の受注も同じく「－」になる。受注一覧（`order-table-row.tsx`）は従来通り
  NULL のとき確度バッジを出さない

#### 重複起票防止（dedupe）のNULL product_id対応

`orders_dedupe_key`（`product_id` を含む）はNULLの非等価性により機能しないため、
`product_id IS NULL` の行専用の部分UNIQUE制約 `orders_dedupe_key_unmatched_product`
を追加し、`upsert_order_by_dedupe_key` に対応する分岐を追加した
（`supabase/migrations/20260712000000_add_orders_dedupe_key_unmatched_product.sql`）。

- 部分UNIQUE制約: `(tenant_id, customer_id, deadline_date, extracted_product_name)
  WHERE product_id IS NULL AND deadline_date IS NOT NULL AND extracted_product_name IS NOT NULL`
- `p_product_id IS NULL` の場合、既存行の特定方法を「`product_id` 一致」から
  「`product_id IS NULL AND extracted_product_name` 一致」に切り替えるのみで、
  その後の certainty priority hierarchy（confirmed/completed/canceled保護 →
  manual draft保護 → certainty優先度判定）は既存ロジックをそのまま再利用する
  （新規の分岐ロジックではない）
- `extracted_product_name` または `deadline_date` が NULL で重複判定に使える
  情報が無い場合は、常に新規行として挿入する（重複を許容する）

### 製品名の表記ゆれ辞書による自動補完（Issue #347）

製品未マッチ（Issue #296）や誤マッチの原因の多くは、メール本文中の製品名表記が
`products.name`/`products.code` と完全一致しない「表記ゆれ」であり、担当者が
下書きの `product_id` を選び直すことで都度手動修正されていた。この修正結果を
「生テキスト（`raw_text` = `extracted_product_name` と同じ値）→ 製品」の対応と
して `product_name_aliases` テーブルへ蓄積し、以後の自動マッチングに活用する。

- `_resolve_product_id()`（`pdf_order_parsing_service.py`）は
  `match_product_by_alias()`（`product_matching_service.py`）による別名辞書の
  完全一致検索を、`products.code` 完全一致・pg_trgm 曖昧検索よりも前段で行う。
  一致すればそれを最上位の確度として即採用し、以降の照合はスキップする
- 別名は顧客単位でスコープされる（Issue #349）。`match_product_by_alias(db,
  tenant_id, customer_id, raw_text)` / `_resolve_product_id(db, tenant_id,
  customer_id, ...)` は明細ごとに解決済みの `customer_id`（`_require_customer_id`）
  を受け取り、`(tenant_id, customer_id, raw_text)` の完全一致のみを見る。該当顧客の
  別名が無い場合に**他顧客の別名へフォールバックはしない**（誤爆防止）
- 別名の記録は `backend/app/services/product_alias_service.py` の
  `record_correction_if_applicable()` が担い、`PATCH /orders/{id}`（`orders/crud.py`）と
  `POST /orders/{id}/split`（`orders/email_intake.py`）の両経路から呼ばれる。対象注文が
  `source_type='email'` かつ `extracted_product_name` が設定されている場合のみ、
  修正前後で `product_id` が変化したときに発火する（手動起票の注文編集では
  発火しない）
- 別名登録自体は承認不要（`order_handler` 権限で完結）だが、
  `product_name_alias_history` に「いつ・誰が・どの注文をトリガに」修正したかを
  追記のみで記録する。詳細なテーブル定義・履歴閲覧APIは
  [product-master.md](./product-master.md#別名辞書-product_name_aliases)
  を参照

### 顧客別プロンプトによる注文番号抽出（Issue #366）

受注書フォーマットは顧客ごとに大きく異なり、特に「注文番号／注文No.」の位置・粒度・
呼称がばらつくため、汎用プロンプト1本では安定して抽出できない。顧客固有の抽出指示
（自然言語のプロンプト断片）と、抽出スキーマへの注文番号フィールド追加で対応する。
本Issueは **dedupe への統合前の観察フェーズ**であり、`customer_order_no` は保存・
表示のみで、重複判定（`upsert_order_by_dedupe_key` のキー・優先順位）には一切使わない
（本体は後続 Issue #365）。

**顧客固有プロンプト断片（`customers.order_extraction_prompt`、nullable）**

- `pdf_order_parsing_service._parse_one()` がステージング行の `customer_id` から
  `_get_customer_extraction_prompt()` で引き、`extract_order_lines()` /
  `extract_email_order_lines()` の第2引数へ渡す
- 抽出サービスは、断片が非NULLなら汎用プロンプトの末尾に「【この顧客固有の抽出指示】」
  として**追記**する（汎用プロンプトは共通ベースとして維持）。抽出スキーマ
  （`output_config.format` のフィールド定義）は変更せず、「どこを見てどう埋めるか」の自然言語指示のみ
- 断片が NULL の顧客は従来どおり汎用プロンプトのみで処理し、挙動は変わらない
- RLS は `customers` の既存 tenant isolation ポリシーで自動的にカバーされる
- 断片は顧客マスタの「取り込み設定」画面（`platform_admin` のみ）で編集する。過去のPDFで
  今の指示と編集中の指示を試し読みして比べてから保存でき、変更履歴が残る（Issue #602。
  詳細は [customer-extraction-prompt.md](./customer-extraction-prompt.md)）。以前は本番で対象
  customer を `SELECT` で確認 → ユーザー承認の上で個別 `UPDATE` していた

**抽出スキーマの注文番号フィールド（PDF・メール両方の `_EXTRACT_TOOL`）**

- `document_order_no`（文書レベル。1注文書＝1番号。多くの顧客はこれ）
- 明細 `line_items[].line_order_no`（明細レベル。1文書に複数の注文No.がある
  昭和製作所のようなケースで使用。無ければ null）

**明細ごとの `customer_order_no` 解決（`_resolve_customer_order_no()`）**

1. 明細の `line_order_no` があればそれ
2. 無ければ文書レベルの `document_order_no`
3. どちらも無ければ `_generate_auto_customer_order_no()` がアプリ側で採番した値
   （注文番号が文書に存在しない飯野製作所等）。`(customer_id, 空白正規化した
   文書テキスト)` の SHA-256 先頭10桁から `AUTO-xxxxxxxxxx` を生成する。同じ文書を
   再パースしても同じ番号になり、連番管理テーブルを持たずに観察・重複判定の土台と
   して安定する

1・2 の値は `_normalize_order_no_digits()` で**丸数字・全角数字を半角アラビア数字へ
正規化**してから返す（Issue #370）。昭和製作所は1ファイルに複数注文が入り、明細表で
品名単位に `①②③…` の連番が振られるため、顧客固有プロンプトで
`line_order_no` = `<文書の注文番号>-<連番>`（例: `C1869-①`）を返させ、保存時に
`C1869-1` へ畳む。丸数字 `①`–`⑳` は Unicode 上で連続だが `㉑`（U+3251）以降は非連続で、
「連番が10を超えたとき」に単純なコードポイント演算では扱えない。このため変換は
ブロック単位（`①`–`⑳` / `㉑`–`㉟` / `㊱`–`㊿` / `⓪` / 全角 `０`–`９`）の明示的な
マッピング辞書で行う。ASCII のみの値・`None` は no-op（冪等）で、`AUTO-xxxx` は
アプリ採番の ASCII 値のため正規化対象外。

> 昭和製作所（customer_id=5）の `order_extraction_prompt` 本番投入はコード変更とは分離し、
> マージ後の受注起票から適用する。それまでは `line_order_no` が来ないため挙動不変。

解決した値は `_process_line_item()` から `upsert_order_by_dedupe_key` の
`p_customer_order_no` 引数として渡され、INSERT 時に `orders.customer_order_no` へ
保存される。UPDATE 時は `COALESCE(v_customer_order_no, customer_order_no)`、すなわち
新しい値が非NULL/非空ならそれで更新し、NULL のときだけ既存値を保持する。手動メール起票
（`POST /orders/email-intake`）でも `ManualEmailIntakeLineItem.customer_order_no` で
受け取り保存する。

**表示**

- 受注一覧・詳細レスポンスは `_map_order_response()` が DB 行をそのまま透過するため
  `customer_order_no` を自動的に含む
- フロント: 受注一覧（`orders/page.tsx` + `order-table-row.tsx`）に「顧客注文番号」列、
  受注詳細（`orders/[id]/page.tsx`）に「顧客注文番号」項目を追加（表示のみ）

### 注文書の再送で重複起票しない（Issue #599）

顧客によっては、注文時に送った注文書を納期近辺にもう一度送ってくる（顧客A社では、2ページ目に
「庫入伝票（兼納品書）・現品票」を付けたスキャンの画像PDFで届く。現場は庫入伝票を印刷して送品に
添付している）。読み取りのたびに品名・納期の読み方がぶれると dedupe キー
`(顧客, 製品, 希望納期)` が一致せず、承認後の受注とは別の下書きが起票されていた。
実際に起きたのは、(1) 画像として読んだ再送分で品番が品名に埋もれて製品が照合できず、
`product_id IS NULL` の分岐（製品未照合の受注どうししか比べない）に回った、
(2) 元の受注は #366 より前の起票で `customer_order_no` が NULL、の2つが重なったケース。
ファイル名・ファイルのハッシュは、再送がスキャンし直したファイルなので使えない。

**A. 品名に埋もれた品番での製品照合**（`product_matching_service.match_product_by_embedded_code()`）

- `_resolve_product_id()` の別名辞書 → `products.code` 完全一致 → pg_trgm で決まらなかったときの
  最後の手段。顧客不明（#521）の明細では行わない
- 候補は**その顧客が過去に注文した製品**の `products.code`（`orders` → `products(code)` の埋め込みで
  `fetch_all_rows()` でページングして読む）。テナント全体だと短い品番・似た品番の誤一致が増えるため
- 判定は純粋関数 `find_embedded_product_code()`: 品名・品番と品番を NFKC ＋大文字で揃え、品番の
  前後が英数字でない（語として現れる）ものだけ一致とみなす（`QX5501` は `QX5501A` に当たらない）。
  当たった製品が**ちょうど1つ**のときだけ確定し、品番が `PRODUCT_MATCH_EMBEDDED_CODE_MIN_LENGTH`
  （既定 4）文字未満なら使わない
- 製品が決まれば既存の dedupe キーで承認後の受注と突き合わさり `skipped_downgrade` になる
  （注文番号の無い #366 以前の受注の再送はこれで止まる）

**B. 顧客注文番号での再送の判定**（`pdf_order_parsing_service._find_resent_order_id()`）

- `_process_line_item()` で RPC を呼ぶ前に、同じテナント・顧客・`customer_order_no`（明細の
  `line_order_no` → `document_order_no` → `AUTO-xxxx`）で、`order_type='production'` かつ
  RPC が保護しているステータス（`pending_approval` 〜 `canceled`、`_PROTECTED_ORDER_STATUSES`）の
  受注を探す
- 同じ受注と言える条件（`_pick_resent_order_id()`）: 製品が照合できた明細は製品が一致、照合できなかった
  明細は希望納期と数量が一致。当たる受注が**ちょうど1件**のときだけ再送とする（同じ製品の分納が
  複数あるときは決めず、従来の dedupe キーに任せる）
- 再送なら起票・更新せず、届いたPDFを既存の受注に添付し（同じ `storage_path` が既に添付済みなら
  足さない）、`order_parse_log` に `reason='resent_document'`（detail に既存の受注 ID と読み取った値）を
  残す。正常な運用なので通知は出さず、ログがあるので「起票0件」の通知も出ない。受信メール処理結果
  一覧・Slack ではスキップ扱い（`EMAIL_INTAKE_SKIP_REASONS`）
- 確度が内示の明細も、内示への振り分けより前に同じ再送の判定（`_attach_if_resent()`）を通す。承認依頼以降の受注の再送が
  「内示注文書」の名前で届いても既存の受注に添付し、内示には記録しない（Issue #722）
- 既存の受注が `draft` なら対象外（内示の数量改定・確度の昇格は従来どおり RPC に任せる）
- 製品が一致すれば、読み取った希望納期・数量が違っても再送とみなす（納期変更はホワイトボードが正で、
  注文書の再送で受注を変えない運用。読み取った値は detail に残る）
- 送品の正は弥生なので、再送を理由に送品済みにはしない。添付は `orders.source_attachment_id` を
  変えないので、処理結果一覧の起票件数にも数えない
- 修理等は既存の部分 UNIQUE `orders_repair_customer_order_no_key` で再受信をスキップしている（#493）

顧客ごとに2ページ目（庫入伝票）を読まないようにする抽出指示は、フォーマット変更に追随できない懸念から
見送った（#600、backlog）。

### 内示は受注にせず記録する（Issue #676）

内示・内々示の明細（確度 `forecast` / `forecast_tentative`）は**受注として起票せず**、注文書（ステージング行）ごとに
`order_forecasts` へ保存する。**全顧客で同じ扱い**（今このやり方をしているのは顧客A社だけ）。

顧客A社は月初に注文書を1枚送ってくる。当月分は週ごとの納期・数量の確定注文で、翌月以降は月単位の内示
（翌月 内示／翌々月 内々示／その先3か月分 内示）が同じ表に並ぶ。翌月以降はその月の初旬に改めて注文が来るので
起票は要らないが、前もって着手・材料を手配するために内示の数量は見たい。これまでは内示を下書きの受注にしていたため、
次のことが起きていた。

- 月単位の内示は日付が無く希望納期 NULL で起票され、重複判定（`orders_dedupe_key`）に当たらず、再送のたびに二重に起票された
- 内示の受注が承認されて生産中になり、生産スケジュールが設備を占めた（日報の割り付けの候補にも入る）

**取り込み**（`pdf_order_parsing_service._process_line_items()`）

- テキストPDF・画像PDF・メール本文の3経路とも、明細を `is_forecast_line()`（`order_forecast_service`）で振り分け、
  内示でない明細だけを `_process_line_item()`（`upsert_order_by_dedupe_key`）に渡す。内示の明細は自動シミュ・
  `_mark_superseded_orders()` の対象にもならない
- 内示の明細は `read_line_item()`（受注と同じ製品の照合）で解釈し、RPC `replace_order_forecasts` で**その注文書の内示を丸ごと置き換える**
  （cron が同じステージング行を処理し直しても二重にならない）。`order_parse_log` に `reason='forecast_recorded'`（detail は件数）を残す。
  受信メール処理結果・Slack では、内示だけの注文書は独立した区分「内示」（`outcome='forecast'`、`EMAIL_INTAKE_FORECAST_REASONS`。
  スキップに紛れて取りこぼしに気づけなかったため。Issue #722）、当月の確定分も起票した注文書は「起票」（一覧は「起票 n件・内示 m件」。
  内示の件数は `order_forecasts` の行数 `forecast_count`）
- 期間は抽出スキーマの明細に足した `forecast_period_start` / `forecast_period_end`（`YYYY-MM`、PDF とメール本文で共通の
  `FORECAST_PERIOD_PROPERTIES`）で受け取り、`forecast_period()` で月の1日にそろえる。期間が無ければ納期の月、片方だけなら1か月、
  開始が終了より後なら不明（NULL）
- 数量は0（内示なし）も残す。負の値・読めない値は NULL（数量不明）
- 顧客不明（#521）の注文書の内示も `customer_id` NULL で残す
- **抽出の出力の上限は 16000**（`EXTRACTION_MAX_TOKENS`、メール本文も同じ）。Claude Sonnet 5 は `thinking` を省略すると
  adaptive で思考し、思考も `max_tokens` に数えられる。内示の期間を足した後、月次の注文一覧表で思考だけで 4096 を使い切り
  （本文の出力0文字、`stop_reason=max_tokens`）、試し読みが「明細なし」になった。上限で切れたときは警告をログに残す
  （テキストPDFは空の結果のままメール本文の読み直しに回るので、ログが無いと気づけない）

**`order_forecasts`**（`20261110000000_add_order_forecasts.sql`）

- 注文書ごとの行（`source_attachment_id` → `order_attachments`、ON DELETE CASCADE）。古い注文書の内示は前回比のために残し、
  顧客の最新の内示は「最も新しく受信した注文書の内示」として読み出し時に決める（一覧は PR2）
- 製品・顧客の FK は ON DELETE SET NULL。重複製品・重複顧客の統合で統合元が消えても内示は残り、表記から辿れる。
  統合 RPC の付け替え対象には入れていない（次の注文書からは統合先に照合される）
- 書き込みは cron（service role）だけ。RLS は SELECT ポリシー（`is_tenant_member`）のみで、RPC の実行権限も service role に絞る
- 反映先の内示（`forecast_id`）と明細の納期（`delivery_date`、`forecast_delivery_date()` で検証した `YYYY-MM-DD`）を持つ（#726）

### 内示（`forecasts`）への反映（Issue #726、Epic #721）

注文書ごとの明細（`order_forecasts`）は証跡として残し、注文書をまたいだ1件の「内示」（`forecasts`）へ反映する。
画面（一覧・手での変更・受注にする）は [forecasts.md](forecasts.md)（#728）。受注との結び付け（受注・内示のトリガー）は [forecasts.md の「受注との結び付け」](forecasts.md#受注との結び付けissue-730)（#730）。

**単位**（`forecast_dedupe_key()`、`forecasts.dedupe_key` に保存。`(tenant_id, dedupe_key)` UNIQUE）

| 明細 | 単位 |
|---|---|
| 顧客・期間あり、製品を照合できた | 顧客 × 製品 × 期間（開始月〜終了月） |
| 顧客・期間あり、製品が未照合 | 顧客 × 品名（前後・連続の空白（全角を含む）を詰めて小文字）× 期間 |
| 顧客不明（#521）・期間が読めない・品名も無い | 注文書の明細ごと（`line:<注文書>:<行>`。別の顧客の内示かもしれないのでまとめない） |

- 「1月〜3月 内示」のように複数の月をまとめた内示は月に分けない（数量を月に分ける根拠が無い）
- キーを列から求める部分 UNIQUE にしないのは、製品・顧客の FK（ON DELETE SET NULL）で統合元が消えたときに別の内示と同じキーに
  なって統合が一意制約で失敗しうるため。統合 RPC の付け替え対象にも入れない（次の注文書からは統合先の製品の内示になる）

**反映**（`reflect_order_forecasts()`。`replace_order_forecasts` が明細を置き換えた後に同じトランザクションで呼ぶ）

- 同じ注文書の同じ単位の明細はまとめる: 数量は合計（1行でも数量不明なら不明）、希望納期は最も早い日（月単位の内示は空）、
  確度は内示を内々示より優先
- 同じ単位の内示が無ければ作る（`created_from_document`）。**数量0（内示なし）からは作らない**（既存の内示は0に更新する）
- あれば注文書の値で更新する（値が変わったときだけ `updated_from_document` に前後を残す）。ただし
  - **手で直した（`manually_edited_at` あり）・取り消した（`status='canceled'`）内示は更新しない**。値が違えば
    `document_not_applied`（前＝今の値、後＝注文書の値）を残す。同じ注文書を処理し直しても1回だけ
  - 反映済みの注文書（`source_received_at`＝`order_attachments.created_at`）より受信が古い注文書では更新しない（処理し直しで値が戻らない）
- 反映しなかった明細も `order_forecasts.forecast_id` で内示に結び付ける（画面で注文書の値を並べて見せるため）
- 手修正の判定は行ロック（`FOR UPDATE`）の後に読むので、画面からの変更と取り込みが競合しても上書きしない。そのため反映は
  Python ではなく SQL 関数に置いている
- マイグレーション（`20261113000000_add_forecasts.sql`）で既存の `order_forecasts` を受信日時の順に反映した

**`forecast_events`**（追記のみ）: `created_from_document` / `updated_from_document` / `document_not_applied` を取り込みが書く。
`manually_updated` / `canceled` / `reopened` は画面の RPC（#728）、`linked` / `unlinked` は結び付けの Issue で書く。
`forecasts` / `forecast_events` とも RLS は SELECT ポリシー（`is_tenant_member`）のみで、画面からの書き込みも SECURITY DEFINER の RPC だけ（[forecasts.md](forecasts.md#db20261114000000_add_forecast_manual_editssql)）。

**この顧客の注文書の読み方**（顧客ごとの抽出指示 #602 で指示する）: 当月の週ごとの行は、赤字（内示からの変更数量）・黒字の
区別なくすべて確定。当月の合計欄は読まない（明細として拾うと当月分が二重に起票される。合計欄は週の行の合計と合わないことがあり、
理由は分かっていない）。

既に起票済みの内示の受注（承認済みで生産中のものを含む）は、この変更では片付けない。取り消しの API・画面は無いので、
対象を確認してから SQL で取り消し、生産スケジュールも消す（#676）。

---

## DB スキーマ変更

`supabase/migrations/20260702000000_add_order_status_forecast.sql`（Issue #249）:

- `orders.status` の CHECK制約を DROP + 再作成し、`forecast` / `forecast_tentative` を追加
  （text CHECK制約のため `ALTER TYPE ADD VALUE` は使えない）
- 新規 UNIQUE 制約 `orders_dedupe_key`: `(tenant_id, customer_id, product_id, deadline_date)`
  - 既知の制約: `product_id` または `customer_id` が `NULL` の行は NULL の非等価性により
    デデュープキーとして機能しない。`product_id` が NULL の行の重複排除は
    `orders_dedupe_key_unmatched_product`（Issue #296、後述）で別途対応した
- 新規テーブル `order_parse_log`: `id, tenant_id, order_attachment_id (FK), reason, detail (jsonb), created_at`
  - `reason`: `no_product_match` / `downgrade_skipped` / `draft_conflict_skipped`
    （Issue #249時点の `duplicate_skipped` は Issue #252 で上記2種に置き換え）

`supabase/migrations/20260702000001_add_order_upsert_by_dedupe_key.sql`（Issue #252）:

- `orders.superseded_at timestamptz`（nullable）を追加
- `create_order_skip_duplicate` を削除し、`upsert_order_by_dedupe_key` を新設
  （唯一の呼び出し元 `pdf_order_parsing_service._process_line_item` を置き換え）

`supabase/migrations/20260705000000_separate_customer_certainty_from_status.sql`（Issue #267）:

- `orders.customer_certainty text`（nullable）を追加
- `orders.status` の CHECK制約を元の4値（`draft`/`confirmed`/`completed`/`canceled`）に戻し、
  `forecast`/`forecast_tentative` を除外
- 既存データ移行: `status IN ('forecast', 'forecast_tentative')` だった行は
  `customer_certainty` に値を退避し `status='draft'` に。`status='confirmed' AND
  confirmed_at IS NULL`（ユーザーが一度も確定操作をしていないのに本バグで確定済みに
  されていた行）も `customer_certainty='confirmed'`, `status='draft'` に是正
- `upsert_order_by_dedupe_key` の `p_status` パラメータを `p_customer_certainty` に置き換え

### `orders.status` の全定義（ProductPlanner側のワークフローステータス）

| 値          | 意味                 |
|--------------|----------------------|
| `draft`      | 下書き               |
| `confirmed`  | 確定/スケジュール済（`/orders/{id}/confirm` でのみ遷移） |
| `completed`  | 完了                 |
| `canceled`   | キャンセル           |

`supabase/migrations/20260819000001_add_product_name_aliases.sql`（Issue #347）
および `20260829000000_scope_product_name_aliases_by_customer.sql`（Issue #349）:

- 新規テーブル `product_name_aliases`: `id, tenant_id, customer_id (FK, ON DELETE
  CASCADE, NOT NULL), product_id (FK, ON DELETE CASCADE), raw_text, created_by,
  created_at, updated_at`。`(tenant_id, customer_id, raw_text)` UNIQUE（#349 で
  `customer_id` を追加）。同一キーへの再修正は UPSERT（上書き）する。#349 適用時
  点で両テーブルは本番含め空だったためバックフィル不要
- 新規テーブル `product_name_alias_history`: `id, tenant_id, customer_id (FK, ON
  DELETE SET NULL), customer_name_snapshot, product_id (FK, ON DELETE SET NULL),
  product_name_snapshot, raw_text, changed_by, changed_at,
  action ('created'/'updated'), source_order_id (FK, ON DELETE SET NULL),
  source_order_label_snapshot`。追記のみ（UPDATE/DELETEしない）。#349 で
  `customer_id` / `customer_name_snapshot` を追加（顧客削除後もスナップショットで
  文脈を追える）
- 両テーブルとも RLS (`is_tenant_member(tenant_id)`) を設定

`supabase/migrations/20260712000000_add_orders_dedupe_key_unmatched_product.sql`（Issue #296）:

- 部分UNIQUE制約 `orders_dedupe_key_unmatched_product`（`product_id IS NULL` の行専用）を追加
- `upsert_order_by_dedupe_key` に `p_product_id IS NULL` の分岐を追加
  （既存の `orders.product_id`/`orders.extracted_product_name` カラムは
  `20260618000000_gmail_intake_v2.sql` で追加済みのため変更なし）

### `orders.customer_certainty` の全定義（顧客側の確度、参考情報）

| 値                    | 意味                       |
|------------------------|----------------------------|
| `null`                 | 確度情報なし（手動起票、またはPDF解析失敗・抽出確度が許容値外で判定不能。Issue #474） |
| `confirmed`            | 確定納期・PO番号明記        |
| `forecast`             | 内示                        |
| `forecast_tentative`   | 内々示                      |

`orders.status` とは独立しており、`customer_certainty` の値が `confirmed` であっても
`status` は自動では `confirmed` にならない（Issue #267）。

`supabase/migrations/20260902000000_add_customer_order_extraction_prompt.sql`（Issue #366）:

- `customers.order_extraction_prompt text`（nullable）を追加。RLS は `customers` の
  既存 tenant isolation ポリシーで自動的にカバーされる
- `orders.customer_order_no text`（nullable・制約なし）を追加。社内採番の
  `orders.order_number`（`orders_tenant_id_order_number_idx` でテナント内ユニーク）
  とは意味が異なるため流用しない
- `upsert_order_by_dedupe_key` に `p_customer_order_no text DEFAULT NULL` を追加し、
  各 INSERT で保存する。UPDATE 時は `COALESCE(v_customer_order_no, customer_order_no)`
  （新しい値が非NULL/非空ならそれで更新、NULL のときだけ既存値を保持）。
  **dedupe キー・優先順位判定は 20260830150000 時点の定義から一切変更しない**
  （末尾に DEFAULT 付き引数を足すと旧シグネチャが残るため、10引数版を `DROP FUNCTION`
  してから作り直す）

---

## 新規ファイル

### Backend

- `supabase/migrations/20260702000000_add_order_status_forecast.sql`
- `backend/app/services/pdf_text_service.py`
  - `extract_text(content: bytes) -> PdfTextResult`
- `backend/app/services/pdf_order_extraction_service.py`
  - `extract_order_lines(pdf_text: str) -> dict`（Claude 構造化出力 `output_config.format`、`PDF_EXTRACTION_MODEL`）
  - `extract_order_lines_from_pdf(pdf_content: bytes) -> dict`（画像PDFを `document` ブロックで渡す、`PDF_IMAGE_EXTRACTION_MODEL`。Issue #520）
- `backend/app/services/pdf_order_parsing_service.py`
  - `parse_pending_order_pdfs(db) -> dict[str, int]`
- `backend/app/routers/cron/_auth.py`
  - `validate_cron_secret(request)`（`gmail_poll.py` と共通化）
- `backend/app/routers/cron/parse_order_pdfs.py`
  - `GET /api/cron/parse-order-pdfs`
- `supabase/migrations/20260819000001_add_product_name_aliases.sql`（Issue #347）
- `backend/app/services/product_alias_service.py`（Issue #347）
  - `record_correction_if_applicable(client, tenant_id, order_before, order_after, changed_by)`
- `backend/app/repositories/supa_infra/master/product_name_alias_repo.py`（Issue #347）
  - `ProductNameAliasHistoryRepository`

### 既存ファイルへの追加

- `backend/app/services/product_matching_service.py`: `match_product_by_code()` を追加。
  `match_product_by_alias()` を追加（Issue #347）
- `backend/app/services/attachment_service.py`: `download_attachment()` を追加
- `backend/app/repositories/supa_infra/common/table_name.py`: `ORDER_PARSE_LOG` を追加。
  `PRODUCT_NAME_ALIASES` / `PRODUCT_NAME_ALIAS_HISTORY` を追加（Issue #347）
- `backend/app/routers/transaction/orders/crud.py`（`update_order`）/
  `backend/app/routers/transaction/orders/email_intake.py`（`split_order`）:
  `record_correction_if_applicable()` の呼び出しを追加（Issue #347）
- `backend/app/routers/master/products.py`: `GET /products/{product_id}/aliases` を追加（Issue #347）
- `backend/requirements.txt`: `pdfplumber==0.11.10`

Issue #252 での追加:

- `supabase/migrations/20260702000001_add_order_upsert_by_dedupe_key.sql`
- `backend/app/services/pdf_order_parsing_service.py`: `_process_line_item` の
  RPC呼び出しを `upsert_order_by_dedupe_key` に置き換え、`_mark_superseded_orders()` を追加
- `backend/app/repositories/supa_infra/transaction/order_repo.py`: `get_all()` を
  オーバーライドし `superseded_at IS NULL` でフィルタ

Issue #267 での変更（顧客側の確度とProductPlannerステータスの分離）:

- `supabase/migrations/20260705000000_separate_customer_certainty_from_status.sql`
- `backend/app/services/pdf_order_parsing_service.py`: `_CERTAINTY_TO_STATUS` を削除し、
  RPCへ渡すパラメータを `p_status` から `p_customer_certainty` に変更。
  `_mark_superseded_orders()` の絞り込み条件を `status='draft' AND customer_certainty IN
  (...)` に変更
- `frontend/src/types/order.ts` / `frontend/src/lib/order-utils.ts`: `customer_certainty`
  フィールド・表示用ラベル/バッジ関数を追加
- `frontend/src/components/orders/order-table-row.tsx` /
  `frontend/src/app/orders/[id]/page.tsx`: 顧客側の確度バッジを追加表示

Issue #420 での変更（抽出の実装方式のみ・挙動と戻り値の契約は不変）:

- `backend/app/services/pdf_order_extraction_service.py` /
  `backend/app/services/email_extraction_service.py`: 明細抽出を強制ツール呼び出し
  （`tool_choice={"type": "tool"}`）から構造化出力（`output_config.format` の
  `json_schema`）へ移行。旧世代モデル向けの JSON 整形手段で、Claude Fable/Mythos 5.1
  では 400 になり将来のモデル移行のブロッカーになるため。抽出スキーマ・戻り値
  （`{"document_order_no": str | None, "line_items": list}`）は変更なし
- `backend/requirements.txt`: `anthropic` の下限を `>=0.40.0` → `>=1.0.0` に更新
  （`output_config` サポート版）

Issue #280 での変更（1ソース:N受注モデル・メール本文/非PDF添付の複数明細対応）:

- `supabase/migrations/20260706000000_add_orders_source_attachment_id.sql`:
  `orders.source_attachment_id` 追加・既存データバックフィル・
  `upsert_order_by_dedupe_key` に `p_source_attachment_id` 追加・
  `notifications.notif_type` に `multi_order_suspected` 追加
- `backend/app/services/email_extraction_service.py`: `extract_email_fields()` を
  廃止し、`extract_email_order_lines()`（line_items配列形式）に置き換え
- `backend/app/services/pdf_order_parsing_service.py`: `_fallback_to_body_extraction`
  を `_process_email_body`（PDFフォールバックと非PDF添付・添付なしメールの共通経路）に
  一般化。`_parse_one` にPDF/非PDF分岐を追加。`_check_multi_order_suspected` を追加
- `backend/app/services/gmail_service.py`: 非PDF添付・添付なしメールの即時order作成
  経路を削除し、PDF添付と同じステージング保存のみに統一
- `backend/app/services/attachment_service.py`: 呼び出し元が無くなった
  `upload_attachment()` を削除
- `backend/app/routers/transaction/notifications.py`: `_PARSE_LOG_NOTIF_TYPES` に
  `multi_order_suspected` を追加
- `frontend/src/types/notification.ts` / `notification-bell.tsx`:
  `multi_order_suspected`（および従前抜けていた `customer_draft_created`）の
  型・表示ラベルを追加（通知ベルは Issue #621 で廃止）

Issue #296 での変更（製品未マッチ明細のNULL product_id下書き起票）:

- `supabase/migrations/20260712000000_add_orders_dedupe_key_unmatched_product.sql`:
  部分UNIQUE制約 `orders_dedupe_key_unmatched_product` の追加、
  `upsert_order_by_dedupe_key` への `p_product_id IS NULL` 分岐追加
- `backend/app/services/pdf_order_parsing_service.py`: `_process_line_item` の
  no-match時early returnを撤廃し、`product_id=NULL`・`extracted_product_name`
  （TRIM済み）でorder作成処理に合流させる。`_mark_superseded_orders` は
  `product_id is not None` の場合のみ呼ぶよう変更
- `backend/app/routers/transaction/orders/simulation.py`（`/orders/{order_id}/simulate`）・
  `backend/app/routers/transaction/orders/approval_workflow.py`（`/orders/{order_id}/confirm`）:
  `product_id IS NULL` のNoneガードを追加し
  `422`（FastAPIの`HTTPException`によりレスポンスボディは
  `{"detail": {"error": "product_unmatched"}}`。フロントの`ApiError.errorCode`は
  `detail.error`を参照する）を返す
- `frontend/src/types/order.ts`: `Order.product_id` を `number | null` に、
  `extracted_product_name` フィールドを追加
- `frontend/src/lib/order-utils.ts`: `getProductName` に
  `extracted_product_name` フォールバック引数を追加
- `frontend/src/app/orders/[id]/page.tsx`: `blocksSimulation` に
  `product_id === null` の判定を追加。製品未識別時の警告メッセージ＋
  編集ダイアログへの導線、`product_unmatched` エラーコードのtoast表示を追加
- 注文一覧・削除確認・一括シミュレーション確認ダイアログの `getProductName`
  呼び出しに `extracted_product_name` を渡すよう更新

Issue #304 での変更（PDF解析失敗時の下書き起票）:

- `backend/app/services/pdf_order_parsing_service.py`: テキスト抽出失敗時に
  `order_attachments.parse_status` 更新・通知のみで打ち切っていた分岐を、
  `_process_unreadable_pdf()` による下書き order 起票に変更。
  `_parse_one()` は失敗時も最終的にステージング行を `parse_status='success'` に更新する

Issue #474 での変更（確度を判定できなかった受注を NULL で保存）:

- `backend/app/services/pdf_order_parsing_service.py`: `_process_unreadable_pdf()` の
  `p_customer_certainty` を `'forecast_tentative'` → `None` に、`_process_line_item()` の
  許容値外 certainty のフォールバック先を `'forecast_tentative'` → `None` に変更
- `frontend/src/components/orders/customer-certainty-value.tsx`（新規）/
  `frontend/src/app/orders/[id]/page.tsx`: 受注詳細の「顧客側の確度」行を常時表示し、
  NULL は「－」を表示

Issue #425 での変更（本番 Render インスタンスの OOM 対策）:

本番（Render, 512MBインスタンス）が OOM でクラッシュし、cron `parse-order-pdfs` が
Webインスタンス自身に高負荷を掛ける構造・`pdf_text_service` のメモリスパイク・未使用の
重量級依存が疑われた（調査の詳細は Issue #425 本文・コメント参照）。今回は下記3点の
低リスクな対策のみ実施し、実行基盤の分離（cron を別サービスへ切り出す案）は見送った。

- `pdf_order_parsing_service.parse_pending_order_pdfs()`: pending 添付の取得に
  `.order("created_at").limit(PARSE_ORDER_PDFS_BATCH_LIMIT)`（デフォルト20件）を追加。
  従来は無制限に全件取得し1リクエスト内で直列処理していたため、pending の滞留時に
  複数PDFのダウンロード〜pdfplumber展開〜Anthropic呼び出しが積み重なりメモリスパイクが
  拡大しうる問題があった。滞留分は次回以降のcron実行に持ち越す（冪等なので分割実行しても安全）
- `pdf_text_service.extract_text()`: PDFのバイト数・ページ数に上限
  （`PDF_TEXT_MAX_BYTES` デフォルト20MB・`PDF_TEXT_MAX_PAGES` デフォルト50ページ）を追加し、
  超過時は `PdfTooLargeError` を送出して処理を拒否する。また、ページごとの
  `extract_text()` 後に `page.flush_cache()` を呼び、pdfplumber の内部レイアウトキャッシュを
  ページ単位で解放するようにした
  - **ダウンロード前ガード（Copilotレビュー指摘対応）**: Storageダウンロード自体が
    PDF全体をメモリ展開するため、`extract_text()` 内のバイト数チェックだけではダウンロード
    時点のメモリ負荷を防げない。`pdf_order_parsing_service._parse_one()` は
    `order_attachments.size_bytes`（ステージング行作成時に記録済み）が
    `MAX_PDF_BYTES` を超えていれば、`download_attachment()` を呼ぶ前に拒否する
    （`_process_oversized_pdf()`）。`size_bytes` が未記録（`None`）の場合は従来どおり
    ダウンロード後の `extract_text()` 側のチェックに委ねる
  - **バッチ化とのスターベーション対策（Copilotレビュー指摘対応）**: `PdfTooLargeError`
    （ダウンロード前ガード・`extract_text()` 内のページ数チェックいずれも）は
    `_process_oversized_pdf()` が `order_parse_log` に `reason='failed_too_large'` で記録した
    上でステージング行を即座に `parse_status='success'` へ更新する。`.order("created_at")
    .limit(N)` でバッチ化した後にこの種の確定的失敗を `pending` のまま残すと、常にバッチの
    先頭（最古）に選ばれ続けて後続の正常な添付の処理をブロックしてしまうため
  - 下書き order は起票しない（`_process_unreadable_pdf` の暗号化/画像PDFケースとは異なり、
    最小対応として今回は見送った）。`failed_too_large` は受信メール処理結果の分類
    （`email_intake_outcome`）にも入っていない。サイズ超過は稀なケースという前提で、頻発するようで
    あれば分類への登録・`order_attachments.parse_status` 値の追加を検討する
- `backend/requirements.txt`: アプリコードから参照のない `azure-functions`（Azure Functions
  時代の残骸）・`pytest`／`pre_commit` とその専用依存（`virtualenv`/`distlib`/`filelock`/
  `platformdirs`/`cfgv`/`identify`/`nodeenv`/`iniconfig`/`pluggy`、azure-functions専用の
  `Werkzeug`、pre_commit専用の`PyYAML`）をruntime依存から除去した（`pytest` は
  `requirements-dev.txt` へ移動）。**`pyiceberg`・`mmh3`・`pyroaring`・`sortedcontainers`・
  `strictyaml`・`pyparsing`・`fsspec` は今回除去していない** — 一見未使用だが、
  `supabase==2.26.0` が依存する `storage3==2.26.0`（Storageクライアント）が `pyiceberg` を
  無条件・かつモジュール読み込み時に即時import（`storage3/_sync/client.py` →
  `analytics.py` → `from pyiceberg.catalog.rest import RestCatalog`）するため、
  `requirements.txt` から行を消しても pip 解決上は再インストールされ、起動のたびに
  実測 約40MB RSS を消費し続ける。`storage3==2.31.0` でこの依存が `extra == 'iceberg'` の
  任意依存・遅延import（`TYPE_CHECKING`／関数内import）に変更されているのを確認済みで、
  正しい直し方は `supabase` 一式を 2.26.0 → 2.31.0 へ更新することだが、
  auth/DB/Storage/Realtime全経路に影響するバージョンアップは本Issueのスコープ外として
  見送った（別Issueで検証してから実施する）→ **Issue #430 で更新・除去済み**（下記）

Issue #430 での変更（supabase SDK 2.26.0 → 2.31.0、pyiceberg の除去）:

- `backend/requirements.txt`: `supabase`・`postgrest`・`storage3`・`realtime`・`supabase-auth`・
  `supabase-functions` を `2.31.0` に更新。`supabase-auth==2.31.0` が `pyjwt[crypto]>=2.12.0` を
  要求するため `PyJWT` も `2.10.1` → `2.12.1` に上げた（アプリは PyJWT を直接 import していない）
- `pyiceberg`・`mmh3`・`pyroaring`・`sortedcontainers`・`strictyaml`・`fsspec` を削除し、
  `pip install -r requirements.txt` の結果にこれらが含まれないことを確認した。**`pyparsing` は残した** —
  pyiceberg 専用ではなく `google-api-python-client` → `httplib2` の依存（Gmail 取り込みで使用）で、
  行を消すとピン留めが外れて無関係に新しい版へ上がるため
- SDK の差分で呼び出し側に影響したのは `storage3` の署名付きURLの型だけだった
  （2.29.0 で `signedURL` が `Optional[str]` に変わった）。`attachment_service.create_signed_urls()` は
  URL が `None` の項目も「生成に失敗したパス」として結果から除外する。そのほか
  - `maybe_single()` は実装が書き換わったが、0件 → `None`・複数件 → `APIError` の挙動は同じ
  - postgrest の GET が 503 / 520（Cloudflare）のとき最大3回リトライするようになった（待ち時間は最大 1+2+4 秒）
  - `StorageApiError` の組み立ては同じで、`upsert="false"` で既存キーへ書いたときの `status == "409"` 判定はそのまま使える
- メモリ削減量（ローカル、Python 3.11 のクリーンな venv に変更前後の `requirements.txt` を入れ、
  `resource.getrusage` の `ru_maxrss` で import 前後の差を計測。各5回の定常値）:

  | 計測対象 | 2.26.0 | 2.31.0 | 削減 |
  |---|---|---|---|
  | `import supabase` | 60.1MB | 41.7MB | 約18MB |
  | `import app.main`（アプリ起動相当） | 143.9MB | 132.0MB | 約12MB |

  Issue #425 で見込んだ「約40MB」は `import pyiceberg.catalog.rest` 単体の値で、その中には
  `pydantic`・`httpx` などアプリが元から読み込むモジュールも含まれていたため、アプリ全体で
  見た削減は約12MBにとどまった

Issue #604 での変更（依存の版をすべて固定）:

- `backend/requirements.txt`: 版が固定されていなかった `anthropic`（`>=1.0.0`）・`uvicorn[standard]`・
  `pydantic-settings` を、CI・本番が使っていた版（`2.3.0` / `0.54.0` / `2.15.0`）に `==` で固定した。
  あわせて固定されていなかった推移的な依存（anthropic の `httpx2` 等、`uvicorn[standard]` の `uvloop` 等、
  google-api-python-client・pdfplumber・openpyxl・email-validator の依存）を、依存元ごとのコメントを付けて追加した。
  クリーンな venv（Python 3.14）に `-r requirements.txt` を入れた `uv pip freeze` とファイルの内容が一致し、
  `--no-build --python-platform x86_64-manylinux_2_28` で wheel だけで入ることを確認した
- anthropic は 1.x 時代の下限指定のまま、インストールした時点の最新版（2.x）が入っていた。2.x は HTTP クライアントが
  `httpx` から `httpx2` に替わったので、テストで anthropic の例外を組み立てるときは `httpx2.Request` /
  `httpx2.Response` を渡す（`httpx` のものでも実行時は通るが、型が合わない）
- `backend/requirements-dev.txt`: 開発用ツール（`ruff` / `mypy` / `pytest` 等）も、新しい版の追加ルール・型チェックで
  コードを変えずに CI だけ落ちるのを防ぐため固定した。本番イメージには入らないので推移的な依存までは固定していない。
  pre-commit のフック（`.pre-commit-config.yaml` の `rev`）が別に版を持っていた件は Issue #606 で解消した
  （pre-commit も venv の `requirements-dev.txt` の版を呼ぶ。[backend-dev-tools.md](backend-dev-tools.md)）

---

## 環境変数

```
# Claude API
PDF_EXTRACTION_MODEL=claude-sonnet-5  # デフォルト。EMAIL_EXTRACTION_MODEL とは別軸で管理
PDF_IMAGE_EXTRACTION_MODEL=claude-opus-5-5  # 画像PDF（FAX・スキャン）の読み取り（Issue #520）

# 製品マッチング (pg_trgm) の自動確定しきい値
PRODUCT_MATCH_AUTO_CONFIRM_THRESHOLD=0.75  # 最上位候補スコアの下限
PRODUCT_MATCH_AUTO_CONFIRM_MARGIN=0.15     # 次点候補とのスコア差の下限

# 複数受注疑いの検知（Issue #280、粗いヒューリスティック）
MULTI_ORDER_SUSPECTED_QUANTITY_THRESHOLD=100000  # 1明細の数量がこれを超えると通知

# OOM対策（Issue #425）
PARSE_ORDER_PDFS_BATCH_LIMIT=20      # 1回のcron実行で処理するpending添付の上限件数
PDF_TEXT_MAX_BYTES=20971520          # extract_text() が処理するPDFのバイト数上限（デフォルト20MB）
PDF_TEXT_MAX_PAGES=50                # extract_text() が処理するPDFのページ数上限
```

---

## 受け入れ条件

- [x] サンプルPDFから複数orderが正しく生成される（単体テストでモック検証に加え、
      `backend/__tests__/e2e/test_pdf_order_parsing_flow.py` で実PDF・実Claude API・
      実Supabaseを用いたe2e検証を実施）
- [x] `certainty` に応じて `orders.customer_certainty` が `confirmed`/`forecast`/`forecast_tentative`
      に正しくセットされる。`orders.status` は常に `draft` で作成される（Issue #267）
- [x] 品番・品名の照合失敗時も `order_parse_log` に記録した上で
      `product_id=NULL` の下書きが起票され、明細がドロップされない（Issue #296）
- [x] 暗号化PDF・画像PDF（テキスト抽出不可）でもクラッシュせず、判明している情報
      （顧客等）だけで下書き order が1件起票され、対応する `order_attachments` 行の
      `parse_status` に失敗理由が引き継がれる（Issue #304）
- [x] テキスト抽出不可PDFの下書き、および抽出確度が許容値外・未指定の明細は
      `customer_certainty=NULL` で起票され、受注詳細で「顧客側の確度: －」と表示される。
      受注一覧は NULL のとき確度バッジを出さない（Issue #474）
- [x] 重複明細（UNIQUE制約抵触）はスキップされ `order_parse_log` に記録される
- [x] 生成された各orderから、対応する添付PDFが注文詳細画面からダウンロードできる
      （既存の `/orders/{order_id}/attachments` エンドポイントを変更なしで再利用）
- [x] マイグレーション（CHECK制約変更、UNIQUE制約、`order_parse_log`）が適用済み
- [x] 同一dedupeキーで `customer_certainty` が `forecast` → `confirmed` に更新されても
      `status` は `draft` のまま変化しない（Issue #252/#267）
- [x] 同一dedupeキーで数量のみ変わった場合、数量が更新される（Issue #252）
- [x] `status='confirmed'/'completed'/'canceled'` な既存orderへの明細は更新されず
      `downgrade_skipped` として記録される（Issue #252/#267）
- [x] `status='draft' AND source_type='manual'`（手動下書き）の既存orderへの明細は
      更新されず `draft_conflict_skipped` として記録される（Issue #252/#267）
- [x] 完全に値が一致する重複はログ記録なしでスキップされる（Issue #252）
- [x] `updated` の場合も `order_attachments` に新しいPDFの添付レコードが追加で紐付けられる（Issue #252）
- [x] `deadline_date` が変わった内示は新規orderとして生成され、旧レコードに `superseded_at` がセットされる（Issue #252）
- [x] `superseded_at` が設定されたorderは注文一覧APIのレスポンスに含まれない（Issue #252）
- [x] PDF文面上で確定納期・PO番号が明記された明細（certainty='confirmed'）でも、
      ユーザーが `/orders/{id}/confirm` を実行するまで `status` は `confirmed` に
      ならない（Issue #267）
- [x] `orders.source_attachment_id` により1ソース(order_attachments)につきN件の
      `orders` を紐づけられる。既存データはバックフィル済み（Issue #280）
- [x] メール本文フォールバック抽出・非PDF添付メール処理が `line_items` 配列形式で
      1メールから複数受注を抽出できる（Issue #280）
- [x] 自動抽出時に1明細の数量が閾値を超える場合、`multi_order_suspected` として
      通知される（Issue #280、粗いヒューリスティック）
- [x] 添付ファイルは1ソースにつき1回のみStorageに保存される（非PDF添付・添付なし
      メールもPDF添付と同じステージング経路に統一、Issue #280）
- [x] 手動分割UIにより、誤って1件にマージされた下書きから、同じ `source_attachment_id`
      を参照するN件の下書きを生成できる（Issue #280 Phase3）
- [x] 製品マッチングが失敗した明細について、`product_id=NULL`・
      `extracted_product_name`付きで下書きが起票される（Issue #296）
- [x] `product_id=NULL` の明細を含む注文詳細画面・注文一覧がエラーにならず表示され、
      製品名部分は `extracted_product_name` をフォールバック表示する（Issue #296）
- [x] `product_id=NULL` の明細に対してシミュレーション実行ボタンが無効化される
      （UXレイヤー、既存の `has_no_routings` ロジックを活用。Issue #296）
- [x] `product_id=NULL` の明細について、同一
      `(tenant_id, customer_id, deadline_date, extracted_product_name)` の内容が
      再度パースされても重複下書きが増殖しない（Issue #296）
- [x] 暗号化PDF・画像PDFで解析自体に失敗した場合も、顧客IDのみで
      `product_id`/`quantity`/`deadline_date` が `NULL` の下書き order が起票される
      （Issue #304）
- [x] `product_name_aliases` / `product_name_alias_history` テーブルがマイグレーションで
      追加され、RLS が設定されている（Issue #347）
- [x] メール起票下書きの `product_id` 修正時（`PATCH /orders/{id}` /
      `POST /orders/{id}/split` の両方）に、共通サービス関数経由で別名が
      自動記録される。手動起票の注文編集では記録されない（Issue #347）
- [x] 同一 `raw_text` への再修正時に履歴が追記され、`product_name_aliases` には
      最新の対応が反映される（Issue #347）
- [x] `product_matching_service` が別名辞書を pg_trgm より優先的に参照する（Issue #347）
- [x] `GET /products/{product_id}/aliases` が登録者表示名・トリガー注文情報を
      含む集約レスポンスを返す（Issue #347）

### 手動分割UI（Issue #280 Phase3）

自動抽出でも1明細に複数受注がマージされてしまうケース（`multi_order_suspected` の
粗いヒューリスティックで検知しきれない場合を含む）に備え、ユーザーが手動で
下書き注文をN件に分割できるUIを実装した。

- `POST /orders/{order_id}/split`（`backend/app/routers/transaction/orders/email_intake.py`）
  - リクエスト: `{"line_items": [{"product_id", "quantity", "desired_deadline",
    "customer_id"?, "customer_certainty"?, "extracted_product_name"?}, ...]}`
    （`line_items` は2件以上必須）
  - 分割対象の注文が `status='draft'` かつ `source_attachment_id` を持つ場合のみ許可
    （手動作成 (`source_type='manual'`) の注文や確定済み注文は分割不可、400）
  - 各明細ごとに新しい `orders` 行を作成し、`source_attachment_id` は元の注文と
    同じ値を設定する。`customer_id`/`customer_certainty` は明細で指定が無ければ
    元の注文の値を引き継ぐ
  - 元の注文が参照していたソース（`order_attachments` の `source_attachment_id`
    行）から `storage_path`/`original_filename`/`content_type`/`size_bytes` を
    取得し、新しい注文それぞれに対して `order_attachments` 行を1件ずつ複製する
    （`_process_line_item` と同じパターン。添付ファイル本体は複製しない）。
    このソース行が見つからない場合（レコード不整合等）は400を返す
  - 分割後の明細が元の注文と同じ `(customer_id, product_id, deadline_date)` を
    指定するケース（内容はそのままに品番だけ変えたい等）では、元の注文が
    残ったまま新規INSERTすると `orders_dedupe_key` が自分自身と衝突してしまう。
    これを避けるため、新規INSERTの前に元の注文の `deadline_date` を一時的に
    `NULL` へ退避する（UNIQUE制約はNULL同士を等価とみなさないため衝突しなくなる）。
    全明細の作成に成功した時点で初めて元の注文を実際に削除し、失敗時は
    `deadline_date` を元に戻すだけで復元が完了する（`id` や紐づく
    `order_attachments` 行を一度も削除しないため、削除→再作成のような
    データ消失は起きない）
  - `orders_dedupe_key` の一意制約違反等で作成が一部失敗した場合、その分割
    リクエスト内で既に作成済みの注文をロールバック（削除）した上で400を返す
  - `order_attachments` のRLSポリシーは元々 `auth.jwt()->>'tenant_id'` クレームを
    直接参照しており、`is_tenant_member(tenant_id)` を使う他の全テーブルと方式が
    異なっていたため、通常のユーザーJWTクライアントでは常にRLS違反になっていた
    （`GET /orders/{id}/attachments` は元々この問題を service role キーで回避して
    いた）。`supabase/migrations/20260710000000_fix_order_attachments_rls_tenant_member.sql`
    でポリシーを他テーブルと同じ `is_tenant_member(tenant_id)` に統一し、
    通常のユーザークライアントで読み書きできるようにした（service role キーは
    アプリコードで使わないという方針を維持するため、根本原因のポリシー自体を修正）
- フロントエンド: 注文詳細ページ (`/orders/[id]`) に「分割」ボタンを追加
  （`status='draft'` かつ `source_type='email'` かつ `source_attachment_id` あり
  の場合のみ表示）。`SplitOrderDialog`
  (`frontend/src/components/orders/split-order-dialog.tsx`) は左ペインに参照元
  メール（件名・顧客・本文・添付ファイル一覧）、右ペインに明細フォーム（2件以上）
  を表示する2ペインレイアウトで、分割単位を判断するのに必要な情報を見ながら
  入力できる。送信すると分割後の一覧ページに遷移する
  - 「N件に分割する」ボタンは入力が揃うまで `disabled` にする（Issue #508）。
    判定は純粋関数 `validateSplitItems()`（`frontend/src/lib/split-order-validation.ts`）
    に集約し、ボタンの `disabled` と送信時のフォールバック検証の両方から参照する
    （条件の二重管理を避ける）。ダイアログを開いた直後は数量欄が全行空のため、
    フィールド単位の赤枠表示は「一度 blur した項目」にのみ適用し（`touched` state）、
    開いた瞬間からエラー色で埋め尽くさないようにしている。無効な理由はフッターに
    1行のテキストで常時表示する。顧客は任意項目のままで無効化条件に含めない。
    バックエンド側は `OrderSplitLineItem.quantity` に `Field(gt=0)` を追加し、
    API を直接叩く経路でも0以下の数量を拒否する（422）
- `useSplitOrder`（`frontend/src/hooks/use-orders.ts`）が上記APIを呼び出し、
  成功時に注文一覧のキャッシュを無効化する
- 参照元メール（件名・顧客・本文・添付ファイル一覧）を表示する左ペインは
  `SourceEmailPanel`（`frontend/src/components/orders/source-email-panel.tsx`）
  として共通コンポーネント化されており（Issue #317）、`SplitOrderDialog` に加えて
  `EditOrderDialog`（`frontend/src/components/orders/edit-order-dialog.tsx`）からも
  利用される。`EditOrderDialog` は `source_type === 'email'` かつ `source_raw` が
  存在する注文を編集する場合のみ、モーダルを2ペインレイアウト
  （`sm:max-w-[820px]`）に切り替えて左に本パネルを表示する。手動作成の注文では
  従来通り単一カラムのフォームのみが表示される。件名/本文の分離ロジック
  （`source_raw` 内の「件名: ...」行を正規表現で切り出す）は
  `splitSubjectAndBody()`（`frontend/src/lib/order-utils.ts`）として共通化されている

---

## スコープ外

- PPAP（パスワード付きPDF）の自動復号
- ~~複数添付ファイルへの対応（1メール1添付の前提を維持）~~ → Issue #384 で対応（1メール = N添付。下記「複数PDF添付の分割ステージング」参照）
- ~~束ね添付メールでのPDF単位の顧客解決（現状は全ステージング行がメール単位で解決した同じ `customer_id` を持つ）~~ → Issue #385 で対応（パース時に `match_customer_by_pdf_text` で企業名突合。上記「束ね添付での PDF 単位の顧客解決」参照）
- PDF文面の顧客突合を **企業名の部分一致以外**（住所・電話番号・エイリアス辞書の拡充、Claude抽出による発注元名の構造化等）へ広げること。まずは企業名の正規化＋部分一致で運用し、精度を見て判断する
- テキスト抽出に失敗したPDF（暗号化・画像）を束ね添付で受けた場合の顧客解決（文面が無いためメール単位の値のまま。OCR前提の別Issue）
- 重複スキップ・照合失敗の通知UI（[notifications.md](notifications.md) Issue #254 で対応、Issue #621 で通知ベルを廃止し受信メール処理結果に一本化）
- ステージング行が長時間 `pending` のまま停滞した場合のリトライ・タイムアウト処理
- `customer_certainty`（`forecast`/`forecast_tentative`）のUIフィルタータブ追加（別途検討）
- `deadline_date` 変更を「同一注文の引き継ぎ」として明示的にUI上で提示する機能（Issue #252スコープ外）
- `order_history`（変更履歴・監査ログ）テーブルの新設（Issue #252スコープ外）
- ステータスの手動格下げ操作、`superseded_at` レコードの物理削除・アーカイブ処理（Issue #252スコープ外）
- 手動分割UI（誤って1件にマージされた下書きから、同じ `source_attachment_id` を参照する
  N件の下書きを生成する機能）は後続Issueで対応（Issue #280スコープ外）
- 複数受注疑い検知の閾値・ヒューリスティックの精緻化（数量異常値以外の条件追加等）は
  本番データの精度を見ながら別途調整（Issue #280スコープ外）
- 製品候補のサジェスト表示・専用レビューUIの新規作成、未マッチ製品名から
  productsマスタへの新規自動登録、複数候補が僅差で並ぶ「曖昧マッチ」の扱い
  （`product_candidates`カラムの活用含む）は別Issue（Issue #296スコープ外）
- `extracted_product_name` の高度な正規化（全角/半角統一・NFKC正規化・記号除去等）。
  `TRIM()` のみ実施し、それ以外の表記ゆれによる取りこぼしは許容する（Issue #296スコープ外）
- 重複下書きが発生してしまった場合の手動マージUI（Issue #296スコープ外）
- `edit-order-dialog.tsx` への抽出済み生テキストのヒント表示強化。現状のUIでも
  `ProductSelector` による製品の選び直し自体は可能（Issue #296スコープ外）

---

## Integrationテスト（Issue #252）

`backend/__tests__/integration/test_order_upsert_by_dedupe_key.py`
（実行: `supabase start` の上で `pytest __tests__/integration/test_order_upsert_by_dedupe_key.py -v --run-integration`）。

`upsert_order_by_dedupe_key` の `customer_certainty` 優先順位判定・数量更新・
confirmed/completed/canceled/手動draftの上書き除外、および `_mark_superseded_orders`
のクエリチェーンは Claude API・Gmail APIの出力に依存しない決定的なDB/SQLロジックのため、
実PDF・実Claude APIを使うe2e tierではなく、ローカル Supabase のみで完結する
integration tier で検証する
（方針の詳細は `backend/__tests__/e2e/CLAUDE.md`, `backend/__tests__/integration/CLAUDE.md` を参照）。
テストごとに専用の tenant/customer/product を作成し、`upsert_order_by_dedupe_key` RPC を
直接呼び出して `action`（inserted/updated/skipped_downgrade/skipped_draft_conflict/
skipped_no_change）と実DB上の状態を検証したのち、テナントごと削除してteardownする。

`TestUpsertOrderByDedupeKeyUnmatchedProduct`（Issue #296）は `product_id=NULL` の
明細に対する `orders_dedupe_key_unmatched_product` 経由の重複判定
（同一`extracted_product_name`+`deadline_date`でのdedupe、TRIM()による表記ゆれ吸収、
`extracted_product_name`がNULLの場合は重複判定せず常に挿入、certainty優先度判定の
再利用）を検証する。

---

## E2Eテスト

`backend/__tests__/e2e/test_pdf_order_parsing_flow.py`（実行: `pytest __tests__/e2e/ -v --run-e2e`）。

order-attachments バケットに事前アップロード済みの実PDF（飯野製作所フォーマット、複数品番・
複数納期・確度混在の注文一覧表）を対象に、`pdf_order_parsing_staging_row` フィクスチャ
（`conftest.py`）でステージング行をDBに直接INSERTしてから `parse_pending_order_pdfs()` を
実行し、実際の Supabase Storage・Claude API を使って以下を検証する:

- 配線・データフロー: ステージング行 → テキスト抽出 → Claude抽出 → 製品照合 → order生成 →
  order_attachments紐付け、という一連の処理が完走し `parse_status` が `success` になること
- 抽出精度: 実在する製品については正しい数量・妥当な納期でorderが生成され、実在しない製品
  （1文字違いの類似製品が製品マスタに存在するケース）は誤って別製品にマッチせず、
  `no_product_match` としてログ記録された上で `product_id=NULL` の下書きが
  生成されること（Issue #296）

テスト対象のPDF実体はfixtureとして使い回すため削除しない。生成された `orders` /
ステージング行 / `order_parse_log` はテストごとに `run_id` で識別してteardownで削除する。

### このテストで発見・修正した実装上の問題

1. **`match_products` の自動確定条件**: 「pg_trgm候補が1件だけなら自動確定」というロジックは、
   品番の1文字違いの別製品（デコイ）が唯一の候補としてヒットした場合に誤って自動確定して
   しまう。「最上位候補のスコアが一定以上、かつ次点候補との差が一定以上」の条件に変更した
   （`PRODUCT_MATCH_AUTO_CONFIRM_THRESHOLD` / `PRODUCT_MATCH_AUTO_CONFIRM_MARGIN`）。
2. **品番でのproducts.name検索フォールバックの欠落**: `products.code` が未整備で、`name` 列に
   品番文字列がそのまま登録されているテナントでは、旧ロジック（`product_name_raw` のみで
   フォールバック検索）では品番と品名が別々に抽出されるPDFの明細をほぼマッチできなかった。
   `product_number_raw` でも `products.name` をpg_trgm検索するフォールバックを追加した。
3. **`customer_matching_service.resolve_or_create_customer` の既存バグ**: 存在しない
   `customers.status` カラムへのINSERTを試みており、新規送信者からのメール受信時（本番の
   メール起票フロー含む）に顧客自動作成が失敗していた。存在しないカラムへの参照を削除した。

---

## 関連

- [order-attachments.md](order-attachments.md): PDFステージング保存基盤（Issue #248、前提）
- Issue #252: 既存orderのupsert処理（内示→確定の昇格・数量更新対応）。本ドキュメントに統合
- [notifications.md](notifications.md): 処理ログの通知UI（Issue #254、Issue #621 で廃止）
- [product-master.md](product-master.md#別名辞書-product_name_aliases): 製品名の表記ゆれ辞書・修正履歴管理（Issue #347）
- [simulation-engine.md](simulation-engine.md): シミュ納期（`simulated_deadline`）・作業開始日の補完と承認時の繰り上げ（Issue #477）
