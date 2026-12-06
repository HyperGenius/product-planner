---
paths:
  - "backend/app/services/pdf_*"
  - "backend/app/services/email_*"
  - "backend/app/services/gmail_service.py"
  - "backend/app/services/zip_attachment_service.py"
  - "backend/app/services/attachment_service.py"
  - "backend/app/services/customer_matching_service.py"
  - "backend/app/services/product_matching_service.py"
  - "backend/app/services/product_alias_service.py"
  - "backend/app/services/extraction_prompt_preview_service.py"
  - "backend/app/services/order_delivery_request_service.py"
  - "backend/app/routers/cron/gmail_poll.py"
  - "backend/app/routers/cron/parse_order_pdfs.py"
  - "backend/app/routers/cron/notify_email_intake_slack.py"
  - "backend/app/routers/transaction/orders/email_intake.py"
  - "backend/app/routers/transaction/orders/attachments.py"
  - "backend/app/routers/transaction/orders/delivery_requests.py"
  - "backend/app/routers/master/customer_extraction_prompt.py"
  - "backend/app/routers/tenant/internal_senders.py"
  - "backend/__tests__/**/*pdf*"
  - "backend/__tests__/**/*email*"
  - "backend/__tests__/**/*gmail*"
  - "backend/__tests__/**/*zip*"
  - "backend/__tests__/**/*extraction*"
  - "backend/__tests__/**/*delivery_request*"
  - "backend/__tests__/**/*internal_sender*"
  - "frontend/src/app/orders/email-intake/**"
  - "frontend/src/app/orders/delivery-requests/**"
  - "frontend/src/app/master/customers/*/extraction-prompt/**"
  - "frontend/src/components/customer-extraction-prompt/**"
  - "frontend/src/**/*delivery-request*"
  - "frontend/src/**/*extraction*"
  - "frontend/src/**/*internal-sender*"
  - "supabase/migrations/*attachment*"
  - "supabase/migrations/*delivery_request*"
  - "supabase/migrations/*extraction*"
---

# 受注の取り込み（Gmail・PDF・メール本文・督促/分納・社内転送者）

- **画像PDF（FAX・スキャン）の受注取り込み（Issue #520）**: pdfplumber でテキストが取れない PDF（`failed_image`）は
  `extract_order_lines_from_pdf()` が PDF のまま `document` ブロックで Claude に渡す。API の失敗は**再試行で通らないもの
  （400 / 413 / 422 → `PdfDocumentRejectedError`）だけを読み取り不能（空の下書き）に落とし**、レート制限・5xx・認証エラーは
  送出してステージング行を `pending` のまま次回の cron に回す（空の下書きを作ると再処理されない）。画像から起票した受注の
  添付行は `parse_status='success_image'`。`order_attachments.parse_status` は列の CHECK（`order_attachments_parse_status_check`）
  なので値を足すときはマイグレーションで張り直す。ステージング行へ要確認のログ（`image_extracted`）を残すのは起票1件以上の
  ときだけにする（先に残すと `_log_if_no_order_created()` が「ログあり」と判定して起票0件のログが残らない）。
  詳細は [docs/features/pdf-order-parsing.md](../../docs/features/pdf-order-parsing.md)
- **zip 添付（Issue #724）**: 送信元の PC の WinZip が送信時に添付を自動で zip にまとめる（`application/octet-stream`、本文は定型文だけ）。
  Gmail の取り込みで `zip_attachment_service.expand_zip_attachments()` が中の PDF を直接の PDF 添付と同じく1ファイル1行にする。zip は外部入力として、
  展開後のサイズは宣言値（`ZipInfo.file_size`）ではなく読んだバイト数で確かめ、入れ子の zip・暗号化は取り出さず、中のファイル名は `original_filename` に
  だけ使う（UTF-8 のフラグが無ければ cp932 で読む）。PDF を取り出せない zip はパースで `failed_archive`（失敗）。テストで zip を作るとき、`writestr()` は
  暗号化のフラグを消し、ASCII 以外の名前には UTF-8 のフラグを付けるので、書いた後のバイト列を書き換えて再現する（`test_zip_attachment_service.py`）。
  詳細は [docs/features/email-order-intake.md](../../docs/features/email-order-intake.md#zip-添付の展開issue-724)
- **注文書の再送（Issue #599）**: 顧客によっては注文時の注文書を納期近辺に（庫入伝票付きのスキャンで）送り直してくる。
  読み取りのたびに品名・納期がぶれるので dedupe キー `(顧客, 製品, 希望納期)` だけでは止まらない。再送は
  **顧客注文番号**で見分け、承認依頼以降の受注だけを対象にする（`_find_resent_order_id()`。下書きは RPC の数量改定に任せる）。
  ファイル名・ファイルのハッシュはスキャンし直しで変わるので使わない。同じ顧客・製品・数量で納期違いの別注文が正当にあるので、
  注文番号なしで (顧客, 製品, 数量) を重複扱いしない。品名に埋もれた品番での照合（`match_product_by_embedded_code()`）は
  候補を**その顧客の注文実績の品番**に絞り、一意のときだけ確定する。詳細は
  [docs/features/pdf-order-parsing.md](../../docs/features/pdf-order-parsing.md#注文書の再送で重複起票しないissue-599)
- **顧客ごとの抽出指示の編集・試し読み（Issue #602）**: 画面は `/master/customers/[id]/extraction-prompt`（`platform_admin` のみ。
  Backend `_EXTRACTION_PROMPT_EDITOR_ROLES`・RPC `save_customer_extraction_prompt`・Frontend `EXTRACTION_PROMPT_EDITOR_ROLES` を揃える）。
  試し読みは取り込みと**同じ関数**で読む（明細の解釈〜製品の照合は `pdf_order_parsing_service.read_line_item()`。取り込みの
  `_process_line_item()` もこれを使う）ので、取り込みの読み方を変えるときは書き込みを伴う処理を `read_line_item()` に入れない。
  顧客 API（`/customers`）は `order_extraction_prompt` を返さない（`_public_customer()`）。`order-attachments` バケットの読み取りは
  `organization_members` の所属で判定するポリシーに張り直したので、ユーザー JWT でダウンロードできる（以前のポリシーは発行されていない
  `auth.jwt() ->> 'tenant_id'` を見ていて読めなかった）。SQL の `btrim()` の既定は半角スペースだけで改行・全角空白を残すので、
  Python の `str.strip()` と揃えるときは除く文字を明示する（`normalize_extraction_prompt()`）。`orders` に `created_at` 列は無い
  （並べるなら `id`。モックの unit テストでは気づけず integration で 42703）。詳細は
  [docs/features/customer-extraction-prompt.md](../../docs/features/customer-extraction-prompt.md)
- **抽出の `max_tokens` は思考も含む**: 抽出のモデル（Claude Sonnet 5 等）は `thinking` を省略すると adaptive で思考し、
  思考のトークンも `max_tokens` に数えられる。スキーマの項目や指示を足すと思考が増え、4096 では JSON が1文字も出ずに
  空の結果（＝「明細なし」）になった。上限は `EXTRACTION_MAX_TOKENS`（16000）にそろえ、`stop_reason` が `max_tokens` /
  `refusal` なら警告をログに残す。プロンプト・スキーマを変えたら、実際の注文書で `usage.output_tokens_details.thinking_tokens`
  と `stop_reason` を見る（単体テストのモックでは気づけない）
- **社内転送者と顧客不明（Issue #521）**: `tenant_internal_senders` に登録したアドレス（社長など）からのメールは、
  差出人での顧客の突合・下書き顧客の作成をせず、本文の候補でも決まらなければ**ステージング行・受注の
  `customer_id` を NULL（顧客不明）にする**。テナント共通の「顧客不明」レコードは作らない（重複判定の UNIQUE に
  `customer_id` が含まれるので、共通レコードだと品番・納期が同じ別顧客の注文が1件に統合される。NULL 同士は一致しない）。
  そのため取り込み・パースの処理では `customer_id` が None になりうる前提で書く（顧客単位の別名辞書・内示の無効化は
  スキップ。PostgREST の `.eq("customer_id", None)` は bigint エラーになる。Issue #262）。顧客の照合は
  `match_customer_by_pdf_text()` が会社名→番号（`customers.fax_number` / `phone_number`、数字だけで比較）の順で行い、
  両者が別の顧客に当たったら確定しない。テキスト PDF の番号は見出し（FAX / TEL）の有無を問わず電話番号の形で拾う
  （FAX 送信元が見出し無しで印字される・`0480(12)3456` のような市内局番の括弧がある。Issue #524）。詳細は [docs/features/internal-senders.md](../../docs/features/internal-senders.md)
- **督促・分割納入の依頼メール（Issue #619）**: 本文の抽出結果の `email_intent` が `delivery_chase` / `split_delivery` のメールは
  **起票せず** `order_delivery_requests` に記録する（`_process_email_body()` → `_process_delivery_request_email()`、理由 `delivery_request`
  は `email_intake_outcome` の SKIP に登録済み）。対象の受注は顧客＋製品で未出荷の生産受注（**下書きも含む**。納期超過のまま下書きの受注に督促が来る）を探し、
  一意に決まらなければ `order_id` NULL の未紐づけにする。受注の納期・数量・ステータスは自動で書き換えない。`email_intent` の判定が
  外れて督促が起票されたときの手当ては抽出プロンプト（`email_extraction_service`）で直す。PDF 添付の経路には趣旨判定が無い。
  受注一覧の行は `useOpenDeliveryRequestCounts()`（1リクエストの共有キャッシュ）で印を付けるため、`OrderTableRow` を描画するテストでは
  MSW の既定ハンドラ（`test-utils/msw/handlers.ts`）が無いと `onUnhandledRequest: "error"` で落ちる。詳細は
  [docs/features/email-order-intake.md](../../docs/features/email-order-intake.md#督促分割納入依頼メールの扱いissue-619)
- **受注と数量・注文番号の違う注文書（Issue #734）**: `upsert_order_by_dedupe_key` は `(顧客, 製品, 希望納期)` が一致した承認依頼以降の受注を
  **数量が違っても** `skipped_downgrade` で守る（同じ納期の追加の注文も UNIQUE で起票できない）。`_process_line_item()` はそのとき受注を読み、
  `is_order_change_suspected()` が真なら `order_delivery_requests` に `kind='order_change'`（注文書の注文番号は `customer_order_no`）で残し、
  `order_parse_log.reason='order_change_suspected'` を記録する。この理由は起票の有無によらず要確認（`EMAIL_INTAKE_ALWAYS_ATTENTION_REASONS`）。
  **受注の数量は自動で変えない**（変更か追加かは顧客に確かめる）。依頼の重複防止キーは `(order_attachment_id, line_index)` なので、
  明細を `_process_line_item()` に渡す経路は `line_index` を渡す。`order_delivery_requests.kind` を足すときは CHECK・Backend の
  `DeliveryRequestKind`・Frontend の型と `DELIVERY_REQUEST_KIND_LABELS` を揃える
- **返信メールの引用と督促の抽出**: 本文だけを抽出に渡す（件名は渡さない）ので、返信の引用（過去の注文・督促の明細）を
  モデルが明細として拾い、新規注文として起票したり過去の明細を督促として記録したりしうる。引用の除去はコードでやらず
  抽出プロンプト・スキーマで指示する（社内転送メールは本文が `From:` から始まり、機械的に切ると注文本文ごと消える）。
  「PDF が無ければ注文とみなさない」は本文だけの注文（#280）を落とすので採らない。督促の受注の紐づけは注文番号があれば
  `customer_order_no` で先に絞る。プロンプトの効果は単体テストでは確かめられないので、本番の `order_delivery_requests` で見る
- **督促・分納の依頼のバッジ（Issue #622）**: 画面は `/orders/delivery-requests`、バッジは `SidebarBadgeKey` の `delivery_requests`
  （`president` / `order_handler`）。件数は一覧と同じ `useOpenDeliveryRequests()` で取り、注文は取得しない
  （`useSidebarBadgeCounts()` は注文系のキーがあるときだけ `useOrders` を有効にする）。未紐づけの依頼の顧客は依頼元の
  `order_attachments.customer_id` から引く。`GET /orders/delivery-requests` は `/{order_id}` 系より先に登録済みのルーターに置く
- **督促・分納の依頼の一覧の中身（Issue #635）**: 一覧の行は依頼の構造化した内容（品名・数量・要望日。本文の抜粋は詳細に回す）と
  受注の現状（希望納期＋超過日数・完成見込み・受注数量＋最終工程の日報の進捗）を並べ、**納期の基準を混ぜず両方を併記**する。
  受注の希望納期の DB 列は `orders.deadline_date`（API では `desired_deadline`）。同じ顧客・受注・受信日時の行が並ぶのは二重記録ではなく
  1通のメールの複数明細（`line_index` 違い）。このページを描画するテストは日報の進捗 `GET /daily-reports/order-progress` の MSW 既定ハンドラに依存する
- 内示の明細の扱いは `.claude/rules/forecasts.md`、顧客の担当者での突合は `.claude/rules/customers.md`
