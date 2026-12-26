import hashlib
import os
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any, cast

from postgrest.exceptions import APIError

from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services.attachment_service import download_attachment
from app.services.customer_matching_service import match_customer_by_pdf_text
from app.services.email_extraction_service import (
    EMAIL_INTENT_DELIVERY_CHASE,
    EMAIL_INTENT_SPLIT_DELIVERY,
    extract_email_order_lines,
)
from app.services.order_delivery_request_service import (
    DELIVERY_REQUEST_PARSE_LOG_REASON,
    ORDER_CHANGE_PARSE_LOG_REASON,
    DeliveryRequestEntry,
    is_order_change_suspected,
    parse_requested_date,
    record_delivery_requests,
    record_order_change_request,
)
from app.services.order_forecast_service import (
    FORECAST_CERTAINTIES,
    FORECAST_PARSE_LOG_REASON,
    forecast_delivery_date,
    forecast_period,
    forecast_quantity,
    is_forecast_line,
)
from app.services.order_simulation_service import auto_simulate_intake_order
from app.services.pdf_order_extraction_service import (
    PdfDocumentRejectedError,
    extract_order_lines,
    extract_order_lines_from_pdf,
)
from app.services.pdf_text_service import MAX_PDF_BYTES, PdfTooLargeError, extract_text
from app.services.product_matching_service import (
    match_product_by_alias,
    match_product_by_code,
    match_product_by_embedded_code,
    match_products,
)
from app.services.repair_order_service import (
    REPAIR_ORDER_TYPE,
    build_repair_work_description,
)
from app.services.zip_attachment_service import is_zip_attachment
from app.utils.logger import get_logger
from supabase import Client

logger = get_logger(__name__)

_VALID_CUSTOMER_CERTAINTIES = {"confirmed", "forecast", "forecast_tentative"}

_KNOWN_UPSERT_ACTIONS = {
    "inserted",
    "updated",
    "skipped_no_change",
    "skipped_downgrade",
    "skipped_draft_conflict",
}

# 承認依頼以降の受注。自動起票で上書きしない（upsert_order_by_dedupe_key が
# skipped_downgrade で保護しているステータスと同じ）。同じ注文書の再送の判定に使う（Issue #599）
_PROTECTED_ORDER_STATUSES = (
    "pending_approval",
    "confirmed",
    "in_progress",
    "manufactured",
    "shipped",
    "completed",
    "canceled",
)

# 自動抽出時に複数受注が1明細にマージされてしまった疑いを検知する粗いヒューリスティック。
# まずは数量の異常値のみを対象とし、本番データの精度を見ながら閾値・条件を調整する前提
# （Issue #280 未解決の論点）。
_MULTI_ORDER_QUANTITY_THRESHOLD = int(
    os.environ.get("MULTI_ORDER_SUSPECTED_QUANTITY_THRESHOLD", "100000")
)

# 1回の cron 実行で処理する pending 添付の上限件数。PDFダウンロード〜pdfplumber展開〜
# Anthropic呼び出しを直列に積み重ねるため、pending が滞留すると1リクエスト内でメモリ
# スパイクが積み重なる（Issue #425）。滞留分は次回以降の cron 実行に持ち越す
# （冪等なので分割実行しても安全）。
_PARSE_ORDER_PDFS_BATCH_LIMIT = int(
    os.environ.get("PARSE_ORDER_PDFS_BATCH_LIMIT", "20")
)


def parse_pending_order_pdfs(db: Client) -> dict[str, int]:
    """
    order_attachments のステージング行 (order_id IS NULL, parse_status='pending') を
    ポーリングし、PDF・メール本文をパースして複数の orders 行を生成する。
    """
    table = SupabaseTableName.ORDER_ATTACHMENTS.value
    result = (
        db.table(table)
        .select("*")
        .is_("order_id", "null")
        .eq("parse_status", "pending")
        .order("created_at")
        .limit(_PARSE_ORDER_PDFS_BATCH_LIMIT)
        .execute()
    )
    staging_rows = cast(list[dict[str, Any]], result.data or [])

    processed = 0
    orders_created = 0
    errors = 0

    for row in staging_rows:
        try:
            orders_created += _parse_one(db, row)
            processed += 1
        except Exception as exc:
            errors += 1
            logger.error(
                f"pdf_order_parsing: staging row {row['id']} failed: {exc}",
                exc_info=True,
            )

    logger.info(
        f"pdf_order_parsing complete: processed={processed} "
        f"orders_created={orders_created} errors={errors}"
    )
    return {
        "processed": processed,
        "orders_created": orders_created,
        "errors": errors,
    }


def _get_customer_extraction_prompt(
    db: Client, tenant_id: str, customer_id: Any
) -> str | None:
    """
    顧客固有の抽出プロンプト断片（customers.order_extraction_prompt）を引く。
    未設定（NULL）・顧客未特定の場合は None を返し、汎用プロンプトのみで抽出する
    （挙動不変）。

    このサービスは cron から管理者クライアント（RLS バイパス）で呼ばれるため、
    RLS の tenant isolation に依存せず、明示的に tenant_id で絞り込む
    （staging_row.customer_id が万一他テナントを指しても他テナントの断片を
    読まないようにする）。
    """
    if customer_id is None:
        return None
    result = (
        db.table(SupabaseTableName.CUSTOMERS.value)
        .select("order_extraction_prompt")
        .eq("tenant_id", tenant_id)
        .eq("id", customer_id)
        .limit(1)
        .execute()
    )
    rows = cast(list[dict[str, Any]], result.data or [])
    if not rows:
        return None
    prompt = rows[0].get("order_extraction_prompt")
    return prompt if isinstance(prompt, str) and prompt.strip() else None


def generate_auto_customer_order_no(
    customer_id: Any, source_text: str | None
) -> str | None:
    """
    注文番号が文書に存在しない顧客（例: 飯野製作所）向けに、アプリ側で
    `customer_order_no` を文書内容から決定的に採番する。

    (customer_id, 正規化した文書テキスト) の SHA-256 から生成するため、同じ文書を
    再パースしても同じ番号になり、観察・重複判定の土台として安定する。連番管理
    テーブルは持たない。文書テキストが空の場合は None。
    """
    normalized = " ".join((source_text or "").split())
    if not normalized:
        return None
    digest = hashlib.sha256(f"{customer_id}\n{normalized}".encode()).hexdigest()
    return f"AUTO-{digest[:10]}"


def generate_pdf_auto_customer_order_no(
    customer_id: Any, pdf_text: str | None, content: bytes
) -> str | None:
    """PDFから起票する受注の採番。テキストPDFは文面から、画像PDFは文面テキストが
    無いためファイルの中身のハッシュから採番する（同じファイルなら同じ番号になる）。"""
    if pdf_text is not None:
        return generate_auto_customer_order_no(customer_id, pdf_text)
    return generate_auto_customer_order_no(
        customer_id, hashlib.sha256(content).hexdigest()
    )


# 丸数字・全角数字 → 半角アラビア数字の変換表。
# (開始コードポイント, 先頭が表す数値, 連続個数) のブロック単位で構築する。
# 各ブロック内は連続だが ㉑ 以降（U+3251〜）は ① ブロックと非連続なため、
# 単一のコードポイント演算では扱えない（Issue #370: 連番が「10 を超えたとき」の懸念）。
_DIGIT_TRANSLATION_BLOCKS = [
    (0x2460, 1, 20),  # ①..⑳
    (0x2474, 1, 20),  # ⑴..⒇（括弧付き）
    (0x24EA, 0, 1),  # ⓪
    (0x24EB, 11, 10),  # ⓫..⓴（白丸・黒数字）
    (0x24F5, 1, 10),  # ⓵..⓾（二重丸）
    (0x24FF, 0, 1),  # ⓿
    (0x3251, 21, 15),  # ㉑..㉟
    (0x32B1, 36, 15),  # ㊱..㊿
    (0xFF10, 0, 10),  # ０..９（全角数字）
]
_DIGIT_TRANSLATION: dict[int, str] = {
    start + offset: str(first_value + offset)
    for start, first_value, count in _DIGIT_TRANSLATION_BLOCKS
    for offset in range(count)
}


def _normalize_order_no_digits(value: str) -> str:
    """
    顧客注文番号に含まれる丸数字（①②③… ㉑… ㊿）・全角数字を半角アラビア数字へ
    畳む。昭和製作所のように明細表の連番（品名単位の ①②③…）を注文番号へ付与する
    ケースで、記号のまま保存すると検索・ソート・手入力がしづらく、また連番が
    ⑳ を超える領域（㉑ 以降）は Unicode 上で ① ブロックと非連続なため、保存時点で
    決定的に半角へ変換しておく（Issue #370）。

    ASCII のみ・変換対象を含まない文字列は入力をそのまま返す（no-op・冪等）。
    """
    if not any(ord(ch) in _DIGIT_TRANSLATION for ch in value):
        return value
    return "".join(_DIGIT_TRANSLATION.get(ord(ch), ch) for ch in value)


def _resolve_customer_order_no(
    line: dict[str, Any],
    document_order_no: str | None,
    auto_order_no: str | None,
) -> str | None:
    """
    明細ごとの顧客注文番号を解決する:
    1. 明細レベルの line_order_no（昭和製作所のように1文書に複数ある場合）
    2. 無ければ文書レベルの document_order_no
    3. どちらも無ければアプリ側で採番した auto_order_no（飯野製作所等）

    1・2 の値は丸数字・全角数字を半角へ正規化してから返す（Issue #370）。
    auto_order_no はアプリ側で採番した ASCII 値のため正規化しない。
    """
    for candidate in (line.get("line_order_no"), document_order_no):
        if isinstance(candidate, str) and candidate.strip():
            return _normalize_order_no_digits(candidate.strip())
    return auto_order_no


def _parse_one(db: Client, row: dict[str, Any]) -> int:
    """1件のステージング行を処理し、生成した order 数を返す。"""
    table = SupabaseTableName.ORDER_ATTACHMENTS.value
    attachment_id = row["id"]

    # PDF添付があればPDFのテキストから明細抽出を試み、明細が0件ならメール本文に
    # フォールバックする。非PDF添付・添付なしメール（storage_path が空）は、
    # そもそもPDFが存在しないため直接メール本文から抽出する（Issue #280）。
    if row.get("content_type") == "application/pdf" and row.get("storage_path"):
        # Storageダウンロード自体がPDF全体をメモリ展開するため、ダウンロード前に
        # わかっている size_bytes で弾けるものは弾く（extract_text() 内のバイト数
        # チェックはダウンロード後にしか効かないため、ダウンロード時点のメモリ負荷は
        # 防げない。Issue #425 レビュー指摘）。size_bytes が未記録（None）の場合は
        # 従来どおりダウンロードしてから extract_text() 側のチェックに委ねる。
        known_size = row.get("size_bytes")
        if isinstance(known_size, int) and known_size > MAX_PDF_BYTES:
            return _process_oversized_pdf(
                db, row, f"size_bytes {known_size} exceeds limit {MAX_PDF_BYTES}"
            )

        content = download_attachment(db, row["storage_path"])
        try:
            text_result = extract_text(content)
        except PdfTooLargeError as exc:
            return _process_oversized_pdf(db, row, str(exc))

        if text_result.failure_reason == "failed_image":
            # テキストを持たない画像PDF（FAX受信・スキャン）は、PDFのまま Claude に
            # 画像として読ませる（Issue #520）。読めなければ従来どおり空の下書き。
            created_count = _process_image_pdf(db, row, content)
            db.table(table).update({"parse_status": "success"}).eq(
                "id", attachment_id
            ).execute()
            return created_count

        if text_result.failure_reason is not None:
            # テキストが取れないPDFは文面から顧客を解決し直せないため、メール単位で
            # 解決済みの customer_id をそのまま使う（挙動不変）。
            created_count = _process_unreadable_pdf(db, row, text_result.failure_reason)
            db.table(table).update({"parse_status": "success"}).eq(
                "id", attachment_id
            ).execute()
            return created_count

        # 束ね添付メール（Issue #384）では全ステージング行がメール単位で解決した
        # 同じ customer_id を持つ。各PDFの文面から顧客を解決し直し、一意に定まれば
        # この添付だけその顧客へ紐づけ直す（Issue #385）。解決できなければメール
        # 単位の customer_id をそのまま使う（「不明な顧客」下書き: Issue #263、
        # 社内転送者からのメールでは None＝顧客不明: Issue #521 を含む）。
        #
        # 再解決した customer_id は「PDF明細から起票する order」にだけ適用する。
        # PDFから明細が取れずメール本文へフォールバックする場合（下記 else）は、
        # 本文はメール全体の内容であり特定PDFの顧客に帰属しないため、元の row
        # （メール単位の customer_id）で処理して回帰を避ける。
        resolved_customer_id = match_customer_by_pdf_text(
            db, row["tenant_id"], text_result.text
        )
        pdf_row = row
        if resolved_customer_id is not None and resolved_customer_id != row.get(
            "customer_id"
        ):
            logger.info(
                f"pdf_order_parsing: attachment {attachment_id} customer re-resolved "
                f"from PDF text: {row.get('customer_id')} -> {resolved_customer_id}"
            )
            pdf_row = {**row, "customer_id": resolved_customer_id}

        customer_extraction_prompt = _get_customer_extraction_prompt(
            db, pdf_row["tenant_id"], pdf_row.get("customer_id")
        )
        extraction = extract_order_lines(
            cast(str, text_result.text), customer_extraction_prompt
        )
        line_items = cast(list[dict[str, Any]], extraction["line_items"])
        document_order_no: str | None = extraction.get("document_order_no")
        auto_order_no = generate_pdf_auto_customer_order_no(
            pdf_row.get("customer_id"), text_result.text, content
        )
        logger.info(
            f"pdf_order_parsing: attachment {attachment_id} "
            f"extracted {len(line_items)} line items "
            f"(document_order_no={document_order_no!r})"
        )

        if is_repair_extraction(extraction):
            # 修理の注文書は明細ごとに起票せず、件名と内訳をまとめて1件にする（Issue #493）
            created_count = _process_repair_order(
                db, pdf_row, extraction, auto_order_no
            )
        elif line_items:
            created_count = _process_line_items(
                db, pdf_row, line_items, document_order_no, auto_order_no
            )
        else:
            # PDFの内容が注文と無関係で明細が1件も抽出できなかった場合、
            # メール本文（source_raw）からの抽出にフォールバックする（Issue #278）。
            # 顧客はメール単位で解決済みの元 row を使う（PDF文面由来の顧客解決を
            # 本文由来の受注へ波及させない）。
            created_count = _process_email_body(
                db,
                row,
                _get_customer_extraction_prompt(
                    db, row["tenant_id"], row.get("customer_id")
                ),
            )
    else:
        # 非PDF添付・添付なしメールは文面から顧客を解決し直せないため、メール単位で
        # 解決済みの customer_id をそのまま使う（挙動不変）。
        customer_extraction_prompt = _get_customer_extraction_prompt(
            db, row["tenant_id"], row.get("customer_id")
        )
        created_count = _process_email_body(db, row, customer_extraction_prompt)
        if created_count == 0 and is_zip_attachment(
            row.get("original_filename"), row.get("content_type")
        ):
            # 取り込み時に PDF を取り出せなかった zip（壊れている・暗号化・上限超え・
            # PDF が無い）。本文からも起票できなければ、中の注文書を取りこぼしている
            # 可能性があるので失敗として残す（Issue #724）
            _log_parse_event(
                db,
                row["tenant_id"],
                row["id"],
                "failed_archive",
                {"original_filename": row.get("original_filename")},
            )

    _log_if_no_order_created(db, row, created_count)
    db.table(table).update({"parse_status": "success"}).eq(
        "id", attachment_id
    ).execute()
    return created_count


def _log_if_no_order_created(
    db: Client, row: dict[str, Any], created_count: int
) -> None:
    """
    パースは成功したのに order が1件も生成されず、parse_log も残らない
    ケースを可視化する（Issue #357。受信メール処理結果の「スキップ」に出る）。

    典型例は、自動抽出した全明細が既存の内示注文と同一キー・同数量・同確度で
    `upsert_order_by_dedupe_key` が `skipped_no_change` を返し、
    `_process_line_item` が黙って False を返し続けたケース。この場合
    `parse_status='success'` だけが記録され、運用側から起票0件に気づけない。

    non_order_email / no_product_match / invalid_quantity など、既に別の理由で
    parse_log が残っている場合は記録しない。
    """
    if created_count > 0:
        return

    tenant_id = row["tenant_id"]
    attachment_id = row["id"]
    existing = (
        db.table(SupabaseTableName.ORDER_PARSE_LOG.value)
        .select("id")
        .eq("order_attachment_id", attachment_id)
        .limit(1)
        .execute()
    )
    if cast(list[dict[str, Any]], existing.data or []):
        return

    detail = {
        "gmail_message_id": row.get("gmail_message_id"),
        "original_filename": row.get("original_filename"),
    }
    _log_parse_event(db, tenant_id, attachment_id, "no_order_created", detail)


def _process_email_body(
    db: Client,
    row: dict[str, Any],
    customer_extraction_prompt: str | None = None,
) -> int:
    """
    メール本文（source_raw）から注文明細行を抽出し、order を生成する。

    PDFから明細が1件も抽出できなかった場合のフォールバック（Issue #278）と、
    非PDF添付・添付なしメールの本処理（Issue #280）を兼ねる共通経路。
    1通のメールに複数明細が含まれる場合も line_items 配列として抽出できる。

    本文からも注文情報が抽出できなかった場合は non_order_email として
    parse_log のみ記録し0を返す。
    """
    tenant_id = row["tenant_id"]
    attachment_id = row["id"]
    body = cast(str, row.get("source_raw") or "")

    extraction = extract_email_order_lines(body, customer_extraction_prompt)
    line_items = cast(list[dict[str, Any]], extraction["line_items"])
    document_order_no: str | None = extraction.get("document_order_no")
    auto_order_no = generate_auto_customer_order_no(row.get("customer_id"), body)

    email_intent = extraction.get("email_intent")
    if email_intent in (EMAIL_INTENT_DELIVERY_CHASE, EMAIL_INTENT_SPLIT_DELIVERY):
        # 督促・分納依頼は既に受けた注文についての連絡なので起票しない（Issue #619）
        _process_delivery_request_email(
            db, row, cast(str, email_intent), line_items, body, document_order_no
        )
        return 0

    if not line_items:
        detail = {"body_snippet": body[:200]}
        _log_parse_event(db, tenant_id, attachment_id, "non_order_email", detail)
        logger.info(
            f"pdf_order_parsing: attachment {attachment_id} "
            "no order information found in email body"
        )
        return 0

    created_count = _process_line_items(
        db, row, line_items, document_order_no, auto_order_no
    )
    logger.info(
        f"pdf_order_parsing: attachment {attachment_id} "
        f"extracted {len(line_items)} line items from email body, "
        f"created {created_count} orders"
    )
    return created_count


def _clean_order_no(value: Any) -> str | None:
    return value.strip() or None if isinstance(value, str) else None


def _process_delivery_request_email(
    db: Client,
    row: dict[str, Any],
    kind: str,
    line_items: list[dict[str, Any]],
    body: str,
    document_order_no: str | None = None,
) -> None:
    """督促・分納依頼のメールを、起票せず既存の受注に紐づけて記録する（Issue #619）。

    本文が言及している明細ごとに、顧客と製品で未出荷の受注を探す。一意に決まらなければ
    未紐づけ（order_id=NULL）のまま残し、受信結果の一覧（スキップ）から確認できる。
    """
    tenant_id = row["tenant_id"]
    attachment_id = row["id"]
    customer_id = _staging_customer_id(row)
    entries: list[DeliveryRequestEntry] = []
    for index, line in enumerate(line_items):
        quantity = line.get("quantity")
        entries.append(
            DeliveryRequestEntry(
                line_index=index,
                extracted_product_name=(
                    line.get("product_name_raw") or line.get("product_number_raw")
                ),
                quantity=quantity if isinstance(quantity, int) else None,
                requested_date=parse_requested_date(line.get("delivery_date")),
                customer_order_no=_clean_order_no(
                    line.get("line_order_no") or document_order_no
                ),
                product_id=_resolve_product_id(
                    db,
                    tenant_id,
                    customer_id,
                    line.get("product_number_raw"),
                    line.get("product_name_raw"),
                ),
            )
        )
    linked = record_delivery_requests(
        db, tenant_id, attachment_id, customer_id, kind, entries, body
    )
    _log_parse_event(
        db,
        tenant_id,
        attachment_id,
        DELIVERY_REQUEST_PARSE_LOG_REASON,
        {
            "kind": kind,
            "request_count": len(linked),
            "linked_order_ids": sorted({o for o in linked if o is not None}),
        },
    )


def _process_image_pdf(db: Client, row: dict[str, Any], content: bytes) -> int:
    """
    テキストを持たない画像PDF（FAX受信・スキャン）を Claude に画像として読ませ、
    明細ごとに order を生成する（Issue #520）。

    - 顧客は、モデルに読み取らせた発行元の会社名・FAX/電話番号で #385 と同じ照合を行い、
      一意に決まった場合だけ付け直す。社内転送者（社長）が件名・本文なしで転送してくる
      ため、メール単位の customer_id は None（顧客不明。Issue #521）であることが多い
    - 付け直した顧客に固有の抽出指示があれば、その指示でもう一度読み取る
      （テキストPDFでは再解決後の顧客の指示で抽出しているのと揃える）
    - 明細が取れない・API が文書を受け付けない場合は、従来どおり空の下書きを
      `failed_image` で起票する（`_process_unreadable_pdf`）
    - FAX は数字の読み違いが起きうるため、起票した受注の添付行は `success_image`、
      ステージング行には `image_extracted` のログを残し、要確認として扱わせる
    """
    attachment_id = row["id"]
    tenant_id = row["tenant_id"]
    email_prompt = _get_customer_extraction_prompt(
        db, tenant_id, row.get("customer_id")
    )
    try:
        extraction = extract_order_lines_from_pdf(content, email_prompt)
        line_items = cast(list[dict[str, Any]], extraction["line_items"])

        pdf_row = row
        resolved_customer_id = match_customer_by_pdf_text(
            db,
            tenant_id,
            extraction.get("issuer_company_name"),
            [
                extraction.get("issuer_fax_number"),
                extraction.get("issuer_phone_number"),
            ],
        )
        if resolved_customer_id is not None and resolved_customer_id != row.get(
            "customer_id"
        ):
            logger.info(
                f"pdf_order_parsing: attachment {attachment_id} customer re-resolved "
                f"from image PDF issuer: {row.get('customer_id')} -> "
                f"{resolved_customer_id}"
            )
            pdf_row = {**row, "customer_id": resolved_customer_id}
            resolved_prompt = _get_customer_extraction_prompt(
                db, tenant_id, resolved_customer_id
            )
            if resolved_prompt is not None and resolved_prompt != email_prompt:
                reextraction = extract_order_lines_from_pdf(content, resolved_prompt)
                if reextraction["line_items"]:
                    extraction = reextraction
                    line_items = cast(list[dict[str, Any]], reextraction["line_items"])
    except PdfDocumentRejectedError as exc:
        logger.warning(
            f"pdf_order_parsing: attachment {attachment_id} image PDF rejected: {exc}"
        )
        return _process_unreadable_pdf(db, row, "failed_image")

    logger.info(
        f"pdf_order_parsing: attachment {attachment_id} "
        f"extracted {len(line_items)} line items from image PDF"
    )
    is_repair = is_repair_extraction(extraction)
    if not line_items and not is_repair:
        return _process_unreadable_pdf(db, row, "failed_image")

    document_order_no: str | None = extraction.get("document_order_no")
    auto_order_no = generate_pdf_auto_customer_order_no(
        pdf_row.get("customer_id"), None, content
    )
    if is_repair:
        created_count = _process_repair_order(
            db,
            pdf_row,
            extraction,
            auto_order_no,
            attachment_parse_status="success_image",
        )
    else:
        created_count = _process_line_items(
            db,
            pdf_row,
            line_items,
            document_order_no,
            auto_order_no,
            attachment_parse_status="success_image",
        )

    _log_if_no_order_created(db, row, created_count)
    if created_count > 0:
        # 起票0件のときに残すと _log_if_no_order_created の「既にログがある」判定を
        # 先に満たしてしまうため、起票できたときだけ残す
        _log_parse_event(
            db,
            tenant_id,
            attachment_id,
            "image_extracted",
            {"line_item_count": len(line_items)},
        )
    return created_count


def is_repair_extraction(extraction: dict[str, Any]) -> bool:
    """抽出結果が修理の注文書か（Issue #493）。

    件名も明細も取れていない場合は作業内容を組み立てられないため、修理と判定されても
    従来の経路（明細なし → メール本文へのフォールバック・読み取り不能扱い）に回す。
    """
    return extraction.get("order_type") == REPAIR_ORDER_TYPE and bool(
        extraction.get("line_items") or extraction.get("subject")
    )


def _earliest_delivery_date(line_items: list[dict[str, Any]]) -> str | None:
    """明細の納期のうち最も早いもの。日付として読めない値は無視する。"""
    dates: list[date] = []
    for line in line_items:
        raw = line.get("delivery_date")
        if not isinstance(raw, str):
            continue
        try:
            dates.append(date.fromisoformat(raw))
        except ValueError:
            continue
    return min(dates).isoformat() if dates else None


def _single_certainty(line_items: list[dict[str, Any]]) -> str | None:
    """明細の確度が1種類に揃っていればその値、揃わない・判定できなければ NULL。"""
    certainties = {line.get("certainty") for line in line_items}
    if len(certainties) == 1:
        certainty = next(iter(certainties))
        if certainty in _VALID_CUSTOMER_CERTAINTIES:
            return cast(str, certainty)
    return None


_REPAIR_DEDUPE_CONSTRAINT = "orders_repair_customer_order_no_key"


def _process_repair_order(
    db: Client,
    staging_row: dict[str, Any],
    extraction: dict[str, Any],
    auto_order_no: str | None,
    *,
    attachment_parse_status: str = "success",
) -> int:
    """
    修理と判定した注文書から、製品・工程を持たない修理の下書きを1件起票する（Issue #493）。

    - 明細ごとの起票（`_process_line_item` → `upsert_order_by_dedupe_key`）は通さない。
      製品の照合・内示の無効化・自動シミュは修理に当てはまらないため
    - 件名と各明細（品名・数量）を `work_description` にまとめ、納期は明細の最も早い日にする
    - 同じ注文書の再受信は部分 UNIQUE `orders_repair_customer_order_no_key`
      （顧客 × 顧客側の注文番号）に当たるので、既存の注文を上書きせずスキップする
      （`repair_duplicate_skipped` を記録する）
    - 実施開始日・完了予定日は受注担当者が入力するので、ここでは入れない
    """
    tenant_id = staging_row["tenant_id"]
    attachment_id = staging_row["id"]
    customer_id = _staging_customer_id(staging_row)
    line_items = cast(list[dict[str, Any]], extraction.get("line_items") or [])
    customer_order_no = _resolve_customer_order_no(
        {}, extraction.get("document_order_no"), auto_order_no
    )

    try:
        result = (
            db.table(SupabaseTableName.ORDERS.value)
            .insert(
                {
                    "tenant_id": tenant_id,
                    "order_type": REPAIR_ORDER_TYPE,
                    "customer_id": customer_id,
                    "work_description": build_repair_work_description(
                        extraction.get("subject"), line_items
                    ),
                    "deadline_date": _earliest_delivery_date(line_items),
                    "customer_certainty": _single_certainty(line_items),
                    "customer_order_no": customer_order_no,
                    "status": "draft",
                    "source_type": "email",
                    "source_raw": staging_row.get("source_raw"),
                    "source_attachment_id": attachment_id,
                }
            )
            .execute()
        )
    except APIError as exc:
        if exc.code == "23505" and _REPAIR_DEDUPE_CONSTRAINT in (exc.message or ""):
            _log_parse_event(
                db,
                tenant_id,
                attachment_id,
                "repair_duplicate_skipped",
                {"customer_order_no": customer_order_no},
            )
            logger.info(
                f"pdf_order_parsing: attachment {attachment_id} repair order "
                "already exists, skipped"
            )
            return 0
        raise

    rows = cast(list[dict[str, Any]], result.data or [])
    if not rows:
        raise RuntimeError(
            f"repair order insert returned no rows for attachment {attachment_id}"
        )
    order_id = rows[0]["id"]
    db.table(SupabaseTableName.ORDER_ATTACHMENTS.value).insert(
        {
            "order_id": order_id,
            "tenant_id": tenant_id,
            "storage_path": staging_row.get("storage_path", ""),
            "original_filename": staging_row.get("original_filename", ""),
            "content_type": staging_row.get("content_type"),
            "size_bytes": staging_row.get("size_bytes"),
            "parse_status": attachment_parse_status,
        }
    ).execute()
    logger.info(
        f"pdf_order_parsing: repair order {order_id} inserted as draft from "
        f"attachment {attachment_id}"
    )
    return 1


def _staging_customer_id(staging_row: dict[str, Any]) -> int | None:
    """
    staging_row.customer_id を取得する。

    None になるのは、社内転送者（社長など）が件名・本文なしで転送してきたメールで
    顧客が決まらず、添付の中身からも決まらなかった場合（顧客不明。Issue #521）。
    以前は「resolve_customer は必ず customer_id を解決する」前提で None を
    不整合として例外にしていたが、顧客不明は customer_id=NULL の受注として起票し、
    受注一覧の「顧客未設定」から担当者に顧客を選ばせる。
    """
    customer_id = staging_row.get("customer_id")
    return int(customer_id) if customer_id is not None else None


def _process_unreadable_pdf(
    db: Client, staging_row: dict[str, Any], failure_reason: str
) -> int:
    """
    PDFのテキストが抽出できず明細抽出自体を行えない場合でも、判明している情報
    （顧客等。顧客未特定時は"不明な顧客"下書き、社内転送者からのメールでは
    None＝顧客不明）だけで product_id・
    quantity・deadline_date が NULL の下書き order を1件起票し、ユーザーが手動で
    内容を補完する起点とする。product_id・deadline_date が共に NULL の行は
    upsert_order_by_dedupe_key が常に新規行としてINSERTするため、他の解析失敗
    ケースと誤って統合されることはない。
    顧客側の確度も判定できないため customer_certainty は NULL（確度不明）で
    起票する（Issue #474。以前は内々示扱いにしていたため誤認を招いていた）。
    """
    tenant_id = staging_row["tenant_id"]
    attachment_id = staging_row["id"]
    customer_id = _staging_customer_id(staging_row)

    rpc_result = db.rpc(
        "upsert_order_by_dedupe_key",
        {
            "p_tenant_id": tenant_id,
            "p_customer_id": customer_id,
            "p_product_id": None,
            "p_quantity": None,
            "p_deadline_date": None,
            "p_customer_certainty": None,
            "p_source_type": "email",
            "p_source_raw": staging_row.get("source_raw"),
            "p_extracted_product_name": None,
            "p_source_attachment_id": attachment_id,
        },
    ).execute()
    rpc_rows = cast(list[dict[str, Any]], rpc_result.data or [])
    action = rpc_rows[0]["action"] if rpc_rows else None

    if action not in _KNOWN_UPSERT_ACTIONS:
        raise RuntimeError(
            f"upsert_order_by_dedupe_key returned unexpected result "
            f"for attachment {attachment_id}: rows={rpc_rows}"
        )

    _log_parse_event(db, tenant_id, attachment_id, failure_reason, {})

    if action != "inserted":
        # NULL/NULLの下書きは常に新規挿入される想定だが、念のため他アクションが
        # 返った場合は order を紐付けずログのみで終える。
        return 0

    order_id = rpc_rows[0]["order_id"]
    db.table(SupabaseTableName.ORDER_ATTACHMENTS.value).insert(
        {
            "order_id": order_id,
            "tenant_id": tenant_id,
            "storage_path": staging_row.get("storage_path", ""),
            "original_filename": staging_row.get("original_filename", ""),
            "content_type": staging_row.get("content_type"),
            "size_bytes": staging_row.get("size_bytes"),
            "parse_status": failure_reason,
        }
    ).execute()
    logger.info(
        f"pdf_order_parsing: order {order_id} inserted as draft from "
        f"unreadable attachment {attachment_id} ({failure_reason})"
    )
    return 1


def _process_oversized_pdf(db: Client, staging_row: dict[str, Any], detail: str) -> int:
    """
    PDFのバイト数・ページ数が上限を超え、メモリ保護のため処理を拒否したケース。

    `_process_unreadable_pdf`（暗号化/画像PDF）とは異なり下書き order は起票しない
    （サイズ超過は稀なケースという前提で、今回は最小対応とする。Issue #425）。
    重要なのは `order_parse_log` に記録した上でステージング行を確定的に
    `parse_status='success'` へ更新し、`pending` のまま残さないこと。
    バッチ処理に `.order("created_at").limit(N)` を導入したことで、`pending` のまま
    残る行は常にバッチの先頭に選ばれ続け、後続の正常な添付の処理を止めてしまう
    （スターベーション。レビュー指摘）。
    """
    table = SupabaseTableName.ORDER_ATTACHMENTS.value
    tenant_id = staging_row["tenant_id"]
    attachment_id = staging_row["id"]

    _log_parse_event(
        db, tenant_id, attachment_id, "failed_too_large", {"detail": detail}
    )
    db.table(table).update({"parse_status": "success"}).eq(
        "id", attachment_id
    ).execute()
    logger.info(
        f"pdf_order_parsing: attachment {attachment_id} rejected as too large ({detail})"
    )
    return 0


def _check_multi_order_suspected(
    db: Client, tenant_id: str, attachment_id: str, line: dict[str, Any]
) -> None:
    """
    1メール/1PDFに複数受注が含まれるにもかかわらず1明細にマージされてしまった
    疑いのあるケースを粗く検知し、parse_log に記録する（Issue #280）。

    現時点では数量が閾値を超える場合のみを対象とする単純なヒューリスティックであり、
    受注の作成自体はブロックしない（受信メール処理結果の「要確認」に出す情報提供のみ）。
    """
    quantity = line.get("quantity")
    if not isinstance(quantity, int) or quantity < _MULTI_ORDER_QUANTITY_THRESHOLD:
        return
    detail = {
        "quantity": quantity,
        "product_number_raw": line.get("product_number_raw"),
        "product_name_raw": line.get("product_name_raw"),
    }
    _log_parse_event(db, tenant_id, attachment_id, "multi_order_suspected", detail)


def _resolve_product_id(
    db: Client,
    tenant_id: str,
    customer_id: int | None,
    product_number_raw: str | None,
    product_name_raw: str | None,
) -> int | None:
    """
    0. product_name_aliases（過去に担当者が確定させた表記ゆれ辞書）の完全一致
       （Issue #347。extracted_product_name と同じ値 = product_name_raw or
       product_number_raw で、明細ごとに解決済みの customer_id と合わせて検索する。
       Issue #349。該当顧客の別名が無ければ他顧客へはフォールバックしない）
    1. products.code の完全一致
    2. products.name に対する品番文字列でのpg_trgm検索
       （code列が未整備で、name列に品番文字列が入っているテナントに対応するため）
    3. products.name に対する品名文字列でのpg_trgm検索
    4. その顧客が過去に注文した製品の品番が、品名・品番に語として含まれるか
       （画像PDFで品番が品名に埋もれた明細のため。Issue #599）
    の順にフォールバックして product_id を解決する。
    """
    alias_raw_text = product_name_raw or product_number_raw
    # 別名は顧客単位なので、顧客不明（Issue #521）の明細では引かない
    if alias_raw_text and customer_id is not None:
        alias_product_id = match_product_by_alias(
            db, tenant_id, customer_id, alias_raw_text
        )
        if alias_product_id is not None:
            return alias_product_id

    product_id: int | None = None
    if product_number_raw:
        product_id = match_product_by_code(db, tenant_id, product_number_raw)
    if product_id is None and product_number_raw:
        match = match_products(db, tenant_id, product_number_raw)
        product_id = match["product_id"]
    if product_id is None and product_name_raw:
        match = match_products(db, tenant_id, product_name_raw)
        product_id = match["product_id"]
    if product_id is None and customer_id is not None:
        product_id = match_product_by_embedded_code(
            db, tenant_id, customer_id, [product_name_raw, product_number_raw]
        )
    return product_id


def _pick_resent_order_id(
    candidates: list[dict[str, Any]],
    product_id: int | None,
    quantity: Any,
    deadline_date: str | None,
) -> int | None:
    """
    同じ注文番号の承認依頼以降の受注から、明細と同じ受注を1件選ぶ（Issue #599）。

    製品が照合できた明細は製品で、照合できなかった明細は希望納期と数量で突き合わせる。
    1つの注文書に同じ製品の分納が複数あるなど、当たる受注が1件に定まらなければ
    再送と判定せず None を返す（従来の dedupe キーでの判定に任せる）。
    """
    if product_id is not None:
        matched = [c for c in candidates if c.get("product_id") == product_id]
    elif deadline_date is not None and quantity is not None:
        matched = [
            c
            for c in candidates
            if c.get("deadline_date") == deadline_date and c.get("quantity") == quantity
        ]
    else:
        matched = []
    return int(matched[0]["id"]) if len(matched) == 1 else None


def _find_resent_order_id(
    db: Client,
    tenant_id: str,
    customer_id: int | None,
    customer_order_no: str | None,
    product_id: int | None,
    quantity: Any,
    deadline_date: str | None,
) -> int | None:
    """
    同じ注文書の再送なら、既に承認依頼以降に進んでいる受注の ID を返す（Issue #599）。

    顧客によっては、注文時に送った注文書を納期近辺に（庫入伝票等を付けたスキャンで）
    送り直してくる。読み取りのたびに品名・納期の読み方がぶれると dedupe キー
    `(顧客, 製品, 希望納期)` が一致せず重複した下書きになるため、顧客注文番号で
    見分ける。下書きは対象外（内示の数量改定・確度の昇格は従来どおり RPC に任せる）。
    """
    if customer_id is None or not customer_order_no:
        return None
    result = (
        db.table(SupabaseTableName.ORDERS.value)
        .select("id, product_id, quantity, deadline_date")
        .eq("tenant_id", tenant_id)
        .eq("customer_id", customer_id)
        .eq("customer_order_no", customer_order_no)
        .eq("order_type", "production")
        .in_("status", list(_PROTECTED_ORDER_STATUSES))
        .execute()
    )
    candidates = cast(list[dict[str, Any]], result.data or [])
    return _pick_resent_order_id(candidates, product_id, quantity, deadline_date)


def _attach_resent_document(
    db: Client,
    staging_row: dict[str, Any],
    order_id: int,
    attachment_parse_status: str,
) -> None:
    """再送されたPDFを既存の受注に添付する（受注詳細から庫入伝票等を開けるように）。

    途中で失敗して cron が同じステージング行を処理し直しても、同じファイルを
    二重に添付しない。
    """
    storage_path = staging_row.get("storage_path")
    if not storage_path:
        # 添付ファイルの無いメール本文由来の明細は、添付するものが無い
        return
    table = SupabaseTableName.ORDER_ATTACHMENTS.value
    existing = (
        db.table(table)
        .select("id")
        .eq("tenant_id", staging_row["tenant_id"])
        .eq("order_id", order_id)
        .eq("storage_path", storage_path)
        .limit(1)
        .execute()
    )
    if existing.data:
        return
    db.table(table).insert(
        {
            "order_id": order_id,
            "tenant_id": staging_row["tenant_id"],
            "storage_path": storage_path,
            "original_filename": staging_row.get("original_filename", ""),
            "content_type": staging_row.get("content_type"),
            "size_bytes": staging_row.get("size_bytes"),
            "parse_status": attachment_parse_status,
        }
    ).execute()


@dataclass(frozen=True)
class LineItemReading:
    """抽出した1明細を、起票の直前まで解釈した結果（DB へは書き込まない）。

    取り込み（`_process_line_item`）と抽出指示の試し読み（Issue #602）で共有し、
    試し読みの結果が実際の起票とずれないようにする。
    """

    product_number_raw: str | None
    product_name_raw: str | None
    # 起票時に orders.extracted_product_name に入れる値（品名 → 無ければ品番、前後の空白を除く）
    extracted_product_name: str | None
    quantity: Any
    deadline_date: str | None
    # 許容値以外は NULL（確度不明）
    certainty: str | None
    line_order_no: str | None
    customer_order_no: str | None
    # 照合できなければ None（product_id=NULL の下書きになる）
    product_id: int | None
    # 内示の期間（開始月・終了月の1日）。内示でない明細・読めない期間は None（Issue #676）
    forecast_period_start: date | None = None
    forecast_period_end: date | None = None

    @property
    def has_valid_quantity(self) -> bool:
        """数量が整数か未指定か（それ以外の明細は起票せずスキップする）。"""
        return self.quantity is None or isinstance(self.quantity, int)

    @property
    def is_forecast(self) -> bool:
        """内示の明細か（受注として起票せず order_forecasts に保存する。Issue #676）。"""
        return self.certainty in FORECAST_CERTAINTIES


def read_line_item(
    db: Client,
    tenant_id: str,
    customer_id: int | None,
    line: dict[str, Any],
    document_order_no: str | None,
    auto_order_no: str | None,
) -> LineItemReading:
    """抽出した1明細の注文番号・確度を解決し、製品を照合する（読み込みのみ）。"""
    product_number_raw = line.get("product_number_raw")
    product_name_raw = line.get("product_name_raw")

    # 表記ゆれ対策はTRIM()のみ行い、全角/半角統一等の高度な正規化は
    # 実運用データを見てから要否を判断する（Issue #296 インクリメンタル方針）。
    extracted_product_name_raw = product_name_raw or product_number_raw
    extracted_product_name = (
        extracted_product_name_raw.strip() if extracted_product_name_raw else None
    )

    certainty_raw = cast(str | None, line.get("certainty"))
    # Claude抽出結果の揺れ・想定外値・未指定でも orders.customer_certainty のCHECK
    # 制約に違反してRPCが失敗しないよう、許容値以外は NULL（確度不明）にする。
    # 内々示へのフォールバックは確度を誤認させるため行わない（Issue #474）。
    # NULL は upsert_order_by_dedupe_key の優先度判定で既存の自動起票 draft を
    # 上書きしない（skipped_downgrade）ため、確度不明の情報で既存行を壊さない。
    certainty = certainty_raw if certainty_raw in _VALID_CUSTOMER_CERTAINTIES else None

    line_order_no = line.get("line_order_no")
    period_start, period_end = (
        forecast_period(line) if certainty in FORECAST_CERTAINTIES else (None, None)
    )
    return LineItemReading(
        product_number_raw=product_number_raw,
        product_name_raw=product_name_raw,
        extracted_product_name=extracted_product_name,
        quantity=line.get("quantity"),
        deadline_date=line.get("delivery_date"),
        certainty=certainty,
        line_order_no=line_order_no if isinstance(line_order_no, str) else None,
        customer_order_no=_resolve_customer_order_no(
            line, document_order_no, auto_order_no
        ),
        product_id=_resolve_product_id(
            db, tenant_id, customer_id, product_number_raw, product_name_raw
        ),
        forecast_period_start=period_start,
        forecast_period_end=period_end,
    )


def _attach_if_resent(
    db: Client,
    staging_row: dict[str, Any],
    reading: LineItemReading,
    attachment_parse_status: str,
) -> bool:
    """同じ注文書の再送なら、既存の受注に添付して `resent_document` を残し True を返す（Issue #599）。

    確度が内示の明細でも先に判定する（承認依頼以降の受注の再送が内示として記録されないように。
    Issue #722）。
    """
    tenant_id = staging_row["tenant_id"]
    attachment_id = staging_row["id"]
    resent_order_id = _find_resent_order_id(
        db,
        tenant_id,
        _staging_customer_id(staging_row),
        reading.customer_order_no,
        reading.product_id,
        reading.quantity,
        reading.deadline_date,
    )
    if resent_order_id is None:
        return False
    # 同じ注文書の再送は起票・更新せず、届いたPDFを既存の受注に添付するだけにする。
    # 正常な運用なので要確認にはしない（起票0件のログも、このログがあるので残らない）。
    # 送品の正は弥生なので、再送を理由に送品済みにはしない（Issue #599）
    _attach_resent_document(db, staging_row, resent_order_id, attachment_parse_status)
    _log_parse_event(
        db,
        tenant_id,
        attachment_id,
        "resent_document",
        {
            "order_id": resent_order_id,
            "customer_order_no": reading.customer_order_no,
            "product_id": reading.product_id,
            "product_name_raw": reading.product_name_raw,
            "quantity": reading.quantity,
            "deadline_date": reading.deadline_date,
        },
    )
    return True


def _process_line_items(
    db: Client,
    staging_row: dict[str, Any],
    line_items: list[dict[str, Any]],
    document_order_no: str | None,
    auto_order_no: str | None,
    *,
    attachment_parse_status: str = "success",
) -> int:
    """抽出した明細を、受注にする明細と内示の明細に振り分けて処理する。起票した受注の数を返す。

    内示（確度 forecast / forecast_tentative）は受注として起票せず、注文書ごとに
    order_forecasts へ保存する（Issue #676）。内示は月単位の見込みで、その月の初旬に改めて
    注文が来るため。全顧客で同じ扱いにする。
    """
    created_count = sum(
        1
        for index, line in enumerate(line_items)
        if not is_forecast_line(line)
        and _process_line_item(
            db,
            staging_row,
            line,
            document_order_no,
            auto_order_no,
            attachment_parse_status=attachment_parse_status,
            line_index=index,
        )
    )
    tenant_id = staging_row["tenant_id"]
    customer_id = _staging_customer_id(staging_row)
    forecast_readings: list[tuple[int, LineItemReading]] = []
    for index, line in enumerate(line_items):
        if not is_forecast_line(line):
            continue
        reading = read_line_item(
            db, tenant_id, customer_id, line, document_order_no, auto_order_no
        )
        # 再送の判定は内示への振り分けより前に行う（Issue #722）
        if _attach_if_resent(db, staging_row, reading, attachment_parse_status):
            continue
        forecast_readings.append((index, reading))
    if forecast_readings:
        _record_forecasts(db, staging_row, forecast_readings)
    return created_count


def _record_forecasts(
    db: Client,
    staging_row: dict[str, Any],
    forecast_readings: list[tuple[int, LineItemReading]],
) -> None:
    """内示の明細を、ステージング行（注文書）の内示として丸ごと保存する（Issue #676）。

    同じステージング行を処理し直しても二重にならないよう、RPC `replace_order_forecasts` が
    その注文書の内示を置き換える。製品は受注と同じ照合（`read_line_item`）で引く。
    RPC は同じトランザクションで、顧客 × 製品 × 期間の内示（`forecasts`）へ反映する
    （手で直した内示は更新しない。Issue #726）。
    """
    tenant_id = staging_row["tenant_id"]
    attachment_id = staging_row["id"]
    customer_id = _staging_customer_id(staging_row)
    rows: list[dict[str, Any]] = []
    for index, reading in forecast_readings:
        rows.append(
            {
                "line_index": index,
                "product_id": reading.product_id,
                "product_name_raw": reading.product_name_raw,
                "product_number_raw": reading.product_number_raw,
                "extracted_product_name": reading.extracted_product_name,
                "period_start": _iso_or_none(reading.forecast_period_start),
                "period_end": _iso_or_none(reading.forecast_period_end),
                "quantity": forecast_quantity(reading.quantity),
                "certainty": reading.certainty,
                "delivery_date": forecast_delivery_date(reading.deadline_date),
            }
        )
    db.rpc(
        "replace_order_forecasts",
        {
            "p_tenant_id": tenant_id,
            "p_attachment_id": attachment_id,
            "p_customer_id": customer_id,
            "p_rows": rows,
        },
    ).execute()
    _log_parse_event(
        db,
        tenant_id,
        attachment_id,
        FORECAST_PARSE_LOG_REASON,
        {"forecast_count": len(rows)},
    )


def _iso_or_none(value: date | None) -> str | None:
    return value.isoformat() if value is not None else None


def _process_line_item(
    db: Client,
    staging_row: dict[str, Any],
    line: dict[str, Any],
    document_order_no: str | None = None,
    auto_order_no: str | None = None,
    *,
    attachment_parse_status: str = "success",
    line_index: int = 0,
) -> bool:
    """
    抽出された1明細から order を生成する。
    生成できた場合 True、数量不正・重複スキップの場合 False を返す。
    品番照合に失敗した場合も product_id=NULL の下書きとして生成するため True を返す
    （Issue #296）。

    document_order_no（文書レベル）・auto_order_no（アプリ側採番）と明細の
    line_order_no から `customer_order_no` を解決し、RPC 経由で orders に保存する
    （Issue #366。dedupe キー・優先順位判定には使わない観察用）。
    """
    tenant_id = staging_row["tenant_id"]
    attachment_id = staging_row["id"]
    customer_id = _staging_customer_id(staging_row)
    reading = read_line_item(
        db, tenant_id, customer_id, line, document_order_no, auto_order_no
    )
    customer_order_no = reading.customer_order_no
    product_number_raw = reading.product_number_raw
    product_name_raw = reading.product_name_raw
    product_id = reading.product_id
    deadline_date = reading.deadline_date

    if _attach_if_resent(db, staging_row, reading, attachment_parse_status):
        return False

    extracted_product_name = reading.extracted_product_name

    if product_id is None:
        # 製品を自動識別できなかった明細も、情報を失わずproduct_id=NULLで
        # 下書きを起票する（Issue #296）。ログは従来どおり記録した上で
        # 処理を継続する（以前はここでFalseを返し明細を丸ごと破棄していた）。
        detail: dict[str, Any] = {
            "product_number_raw": product_number_raw,
            "product_name_raw": product_name_raw,
        }
        _log_parse_event(db, tenant_id, attachment_id, "no_product_match", detail)

    certainty = reading.certainty

    # 抽出結果の揺れ・想定外の型（本来はツールスキーマで int|null に制約されるが、
    # スキーマ変更等で崩れた場合の防御）。不正な値のまま RPC に渡すと不整合な
    # order が作成されてしまうため、明細ごとスキップしてログのみ残す。
    quantity = reading.quantity
    if not reading.has_valid_quantity:
        detail = {
            "product_number_raw": product_number_raw,
            "product_name_raw": product_name_raw,
            "quantity": quantity,
        }
        _log_parse_event(db, tenant_id, attachment_id, "invalid_quantity", detail)
        return False

    _check_multi_order_suspected(db, tenant_id, attachment_id, line)

    rpc_result = db.rpc(
        "upsert_order_by_dedupe_key",
        {
            "p_tenant_id": tenant_id,
            "p_customer_id": customer_id,
            "p_product_id": product_id,
            "p_quantity": quantity,
            "p_deadline_date": deadline_date,
            "p_customer_certainty": certainty,
            "p_source_type": "email",
            "p_source_raw": staging_row.get("source_raw"),
            "p_extracted_product_name": extracted_product_name,
            "p_source_attachment_id": attachment_id,
            "p_customer_order_no": customer_order_no,
        },
    ).execute()
    rpc_rows = cast(list[dict[str, Any]], rpc_result.data or [])
    action = rpc_rows[0]["action"] if rpc_rows else None

    if action not in _KNOWN_UPSERT_ACTIONS:
        raise RuntimeError(
            f"upsert_order_by_dedupe_key returned unexpected result "
            f"for attachment {attachment_id}: rows={rpc_rows}"
        )

    if action == "skipped_downgrade":
        _handle_skipped_downgrade(
            db, staging_row, reading, int(rpc_rows[0]["order_id"]), line_index
        )
        return False

    if action == "skipped_draft_conflict":
        detail = {"product_id": product_id, "deadline_date": deadline_date}
        _log_parse_event(db, tenant_id, attachment_id, "draft_conflict_skipped", detail)
        return False

    if action == "skipped_no_change":
        return False

    # action == "inserted" or "updated"
    order_id = rpc_rows[0]["order_id"]
    # ソースに添付ファイル本体が無い場合（非PDF添付・添付なしメール由来）は、
    # フロントエンドの表示分岐と揃えるため parse_status を "failed_no_attachment" にする。
    # 画像PDFから読み取った明細は "success_image"（要確認の表示用。Issue #520）
    db.table(SupabaseTableName.ORDER_ATTACHMENTS.value).insert(
        {
            "order_id": order_id,
            "tenant_id": tenant_id,
            "storage_path": staging_row.get("storage_path", ""),
            "original_filename": staging_row.get("original_filename", ""),
            "content_type": staging_row.get("content_type"),
            "size_bytes": staging_row.get("size_bytes"),
            "parse_status": (
                attachment_parse_status
                if staging_row.get("storage_path")
                else "failed_no_attachment"
            ),
        }
    ).execute()
    logger.info(
        f"pdf_order_parsing: order {order_id} {action} from attachment {attachment_id}"
    )

    if action == "inserted" and product_id is not None:
        # product_id が未確定の明細は、どの製品の内示を無効化すべきか判断できない
        # ため対象外とする（超過分の後始末は人力での紐付け後に委ねる）。
        _mark_superseded_orders(db, tenant_id, staging_row, product_id, deadline_date)

    if product_id is not None:
        # 作業開始日（未設定なら処理日 JST の翌日）を起点にシミュ納期まで自動算出し、
        # 受注担当者がシミュ実行ボタンを押さずに済むようにする（Issue #477）。
        # updated（数量変更等）でも再シミュして古いシミュ納期を残さない。
        # ベストエフォートのため失敗しても起票自体は成功扱いのまま。
        auto_simulate_intake_order(db, tenant_id, order_id)

    return True


def _handle_skipped_downgrade(
    db: Client,
    staging_row: dict[str, Any],
    reading: LineItemReading,
    order_id: int,
    line_index: int,
) -> None:
    """RPC が既存の受注を守って起票・更新しなかった明細を記録する。

    承認依頼以降の受注と数量・注文番号が違えば依頼として残し（Issue #734）、
    それ以外は従来どおり `downgrade_skipped` を残す。
    """
    if _record_if_order_changed(db, staging_row, reading, order_id, line_index):
        return
    detail = {"product_id": reading.product_id, "deadline_date": reading.deadline_date}
    _log_parse_event(
        db, staging_row["tenant_id"], staging_row["id"], "downgrade_skipped", detail
    )


def _record_if_order_changed(
    db: Client,
    staging_row: dict[str, Any],
    reading: LineItemReading,
    order_id: int,
    line_index: int,
) -> bool:
    """製品・希望納期が同じ承認依頼以降の受注と数量・注文番号が違えば、依頼として残す（Issue #734）。

    `upsert_order_by_dedupe_key` は承認依頼以降の受注を自動処理から守る（skipped_downgrade）ので、
    数量の変更も同じ納期の追加の注文も起票・更新されない。どちらなのかは顧客に確かめるしかないので、
    受注は書き換えず、督促・分納の依頼と同じ一覧に確認の作業として記録する。記録したら True
    （同じ注文書の再処理で記録済みのときも True。ログは1回だけ残す）。
    """
    tenant_id = staging_row["tenant_id"]
    attachment_id = staging_row["id"]
    result = (
        db.table(SupabaseTableName.ORDERS.value)
        .select("id, status, order_type, quantity, customer_order_no")
        .eq("tenant_id", tenant_id)
        .eq("id", order_id)
        .limit(1)
        .execute()
    )
    rows = cast(list[dict[str, Any]], result.data or [])
    if not rows or not is_order_change_suspected(
        rows[0], reading.quantity, reading.customer_order_no
    ):
        return False
    recorded = record_order_change_request(
        db,
        tenant_id,
        attachment_id,
        order_id,
        line_index,
        reading.extracted_product_name,
        reading.quantity,
        parse_requested_date(reading.deadline_date),
        reading.customer_order_no,
    )
    if recorded:
        _log_parse_event(
            db,
            tenant_id,
            attachment_id,
            ORDER_CHANGE_PARSE_LOG_REASON,
            {
                "order_id": order_id,
                "order_quantity": rows[0].get("quantity"),
                "quantity": reading.quantity,
                "order_customer_order_no": rows[0].get("customer_order_no"),
                "customer_order_no": reading.customer_order_no,
                "deadline_date": reading.deadline_date,
            },
        )
    return True


def _mark_superseded_orders(
    db: Client,
    tenant_id: str,
    staging_row: dict[str, Any],
    product_id: int,
    deadline_date: str | None,
) -> None:
    """
    同一 (tenant_id, customer_id, product_id) で異なる deadline_date の
    forecast/forecast_tentative かつ未来日付のレコードを superseded_at で無効化する。

    deadline_date がdedupeキーの一部であるため、内示の納期が前後した場合は
    別レコードとして新規INSERTされる。旧レコードが一覧に残り続けないようにする
    最低限のケア（Issue #252）。
    """
    if deadline_date is None or staging_row.get("customer_id") is None:
        # 顧客不明（Issue #521）の受注は、どの顧客の内示を無効化すべきか判断できない
        return

    now = datetime.now(UTC).isoformat()
    (
        db.table(SupabaseTableName.ORDERS.value)
        .update({"superseded_at": now})
        .eq("tenant_id", tenant_id)
        .eq("customer_id", staging_row.get("customer_id"))
        .eq("product_id", product_id)
        .neq("deadline_date", deadline_date)
        .gt("deadline_date", datetime.now(UTC).date().isoformat())
        .eq("status", "draft")
        .in_("customer_certainty", ["forecast", "forecast_tentative"])
        .is_("superseded_at", "null")
        .execute()
    )


def _log_parse_event(
    db: Client,
    tenant_id: str,
    attachment_id: str,
    reason: str,
    detail: dict[str, Any],
) -> None:
    """order_parse_log に1行記録する。"""
    db.table(SupabaseTableName.ORDER_PARSE_LOG.value).insert(
        {
            "tenant_id": tenant_id,
            "order_attachment_id": attachment_id,
            "reason": reason,
            "detail": detail,
        }
    ).execute()
    logger.info(
        f"pdf_order_parsing: logged {reason} for attachment {attachment_id}: {detail}"
    )
