"""内示の画面の組み立て（Issue #728 / #730, Epic #721）。

内示（`forecasts`）は取り込みが注文書から反映し（#726 の `reflect_order_forecasts()`）、画面からは数量・希望納期を
直す・取り消す（RPC `update_forecast_values` / `set_forecast_status`）。受注との結び付け（`forecast_order_links`）は
受注・内示のトリガーが自動で判定し、画面からは RPC `link_forecast_order` / `unlink_forecast_order` で直す（#730）。
ここは DB から読んだ行を画面の形にまとめる純粋関数だけを持つ。
"""

from collections.abc import Iterable
from datetime import date
from typing import Any, Literal

# 受注済みの状態（保存せず、結び付けた受注から求める）
ForecastOrderState = Literal["none", "partial", "ordered"]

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


def ordered_summary(
    forecast_quantity: int | None, linked_orders: Iterable[dict[str, Any]]
) -> tuple[int, ForecastOrderState]:
    """結び付けた受注から受注済み数量と状態を求める。

    取り消した受注は数えない（結び付けは残る）。状態は
    - none: 取り消していない受注が結び付いていない
    - ordered: 受注済み数量が内示の数量以上。内示の数量が分からない・0 なら、受注が結び付いていれば受注済み
    - partial: それ以外
    """
    active = [o for o in linked_orders if o.get("status") != "canceled"]
    ordered = sum(int(o["quantity"]) for o in active if o.get("quantity") is not None)
    if not active:
        return ordered, "none"
    if not forecast_quantity or ordered >= forecast_quantity:
        return ordered, "ordered"
    return ordered, "partial"


def _month_start(value: date) -> date:
    return value.replace(day=1)


def order_in_forecast_period(forecast: dict[str, Any], order: dict[str, Any]) -> bool:
    """受注の希望納期の月が内示の期間に入るか（自動の結び付けと同じ条件。DB の `forecast_order_key_matches()`）。"""
    start = forecast.get("period_start")
    end = forecast.get("period_end")
    deadline = order.get("deadline_date")
    if not start or not end or not deadline:
        return False
    month = _month_start(date.fromisoformat(str(deadline))).isoformat()
    return str(start) <= month <= str(end)


def rank_candidate_orders(
    forecast: dict[str, Any], orders: Iterable[dict[str, Any]]
) -> list[dict[str, Any]]:
    """結び付けの候補の受注を並べる。希望納期が内示の期間に入る受注を先に、その中は希望納期の早い順。

    候補に `in_period` を付けて返す。
    """
    ranked = [{**o, "in_period": order_in_forecast_period(forecast, o)} for o in orders]
    ranked.sort(
        key=lambda o: (
            not o["in_period"],
            o.get("deadline_date") is None,
            str(o.get("deadline_date") or ""),
            int(o["id"]),
        )
    )
    return ranked
