"""内示の画面の組み立て（Issue #728, Epic #721）。

内示（`forecasts`）は取り込みが注文書から反映し（#726 の `reflect_order_forecasts()`）、画面からは数量・希望納期を
直す・取り消す（RPC `update_forecast_values` / `set_forecast_status`）。ここは DB から読んだ行を画面の形にまとめる
純粋関数だけを持つ。
"""

from collections.abc import Iterable
from datetime import date
from typing import Any

# 手で直した内示に、注文書の値を反映しなかった履歴（`reflect_order_forecasts()` が書く）
DOCUMENT_NOT_APPLIED = "document_not_applied"


def pending_document_value(
    forecast: dict[str, Any], events: Iterable[dict[str, Any]]
) -> dict[str, Any] | None:
    """手で直した内示に、その後に届いた注文書の値（反映しなかった値）があれば返す。

    手で直した日時（`manually_edited_at`）より後の `document_not_applied` の履歴のうち最新のもの。
    直した後に届いた注文書が無ければ（または取り消しで反映しなかっただけなら）None。
    取り消した内示は注文書の値を並べない（取り消しを解除すれば次の注文書から反映される）。
    """
    edited_at = forecast.get("manually_edited_at")
    if edited_at is None or forecast.get("status") == "canceled":
        return None
    candidates = [
        e
        for e in events
        if e.get("forecast_id") == forecast.get("id")
        and e.get("kind") == DOCUMENT_NOT_APPLIED
        and str(e["created_at"]) > str(edited_at)
    ]
    if not candidates:
        return None
    latest = max(candidates, key=lambda e: (str(e["created_at"]), e.get("id") or 0))
    after = latest.get("after") or {}
    return {
        "quantity": after.get("quantity"),
        "desired_deadline": after.get("desired_deadline"),
        "certainty": after.get("certainty"),
        "received_at": latest["created_at"],
    }


def summarize_documents(
    lines: Iterable[dict[str, Any]],
    attachments: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    """内示に反映した注文書の明細（`order_forecasts`）を注文書ごとにまとめる（新しい順）。

    同じ注文書の同じ内示の明細は、反映と同じく数量を合計し（1行でも数量不明なら不明）、納期は最も早い日にする。
    """
    grouped: dict[str, list[dict[str, Any]]] = {}
    for line in lines:
        grouped.setdefault(str(line["source_attachment_id"]), []).append(line)

    documents = []
    for attachment_id, rows in grouped.items():
        attachment = attachments.get(attachment_id, {})
        quantities = [r.get("quantity") for r in rows]
        dates = [r["delivery_date"] for r in rows if r.get("delivery_date")]
        documents.append(
            {
                "attachment_id": attachment_id,
                "original_filename": attachment.get("original_filename"),
                "received_at": attachment.get("created_at"),
                "storage_path": attachment.get("storage_path"),
                "quantity": (
                    sum(q for q in quantities if q is not None)
                    if all(q is not None for q in quantities)
                    else None
                ),
                "delivery_date": min(dates) if dates else None,
            }
        )
    documents.sort(key=lambda d: str(d.get("received_at") or ""), reverse=True)
    return documents


def is_past_forecast(forecast: dict[str, Any], today: date) -> bool:
    """期間の最後の月が今月より前の内示か（期間の分からない内示は過去にしない）。"""
    period_end = forecast.get("period_end")
    if not period_end:
        return False
    return str(period_end) < today.replace(day=1).isoformat()
