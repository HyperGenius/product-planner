# routers/transaction/forecasts.py
"""内示の一覧・詳細・手直し・受注との結び付け（Issue #728 / #730, Epic #721）。

- GET  /forecasts: 内示の一覧（顧客名・製品名、手で直した後に届いた注文書の値、受注済み数量・状態を付ける）
- GET  /forecasts/{id}: 内示の詳細（反映した注文書・履歴・結び付けた受注・結び付けの候補）
- PATCH /forecasts/{id}: 数量・希望納期を直す（以後の注文書で上書きしない）
- POST /forecasts/{id}/cancel・/reopen: 取り消す・取り消しを解除する
- POST /forecasts/{id}/links・DELETE /forecasts/{id}/links/{order_id}: 受注を手で結び付ける・外す（#730）

受注との自動の結び付けは受注・内示のトリガーが行う（`20261115000000_add_forecast_order_links.sql`）。

内示の作成・注文書からの更新は取り込みだけが行う（#726）。画面からの書き込みはユーザー JWT で RPC
（`update_forecast_values` / `set_forecast_status` / `link_forecast_order` / `unlink_forecast_order`）を呼び、
値と履歴を1トランザクションで書く。
操作できるのは事務担当者（RPC の `require_forecast_editor()`・Frontend の `FORECAST_EDITOR_ROLES` と揃える）。
"""

from datetime import datetime
from typing import Any, cast

from fastapi import APIRouter, Depends, HTTPException, status
from postgrest.exceptions import APIError

from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_current_user_role,
    get_supabase_client,
)
from app.models.transaction.forecast_schema import (
    ForecastDetail,
    ForecastLinkCreate,
    ForecastListItem,
    ForecastUpdate,
)
from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services.attachment_service import create_signed_urls
from app.services.daily_report_name_matching_service import fetch_all_rows
from app.services.forecast_service import (
    DOCUMENT_NOT_APPLIED,
    is_past_forecast,
    ordered_summary,
    pending_document_value,
    rank_candidate_orders,
    summarize_documents,
)
from app.utils.calendar import JST
from app.utils.logger import get_logger
from supabase import Client

forecasts_router = APIRouter(prefix="/forecasts", tags=["Forecasts"])

logger = get_logger(__name__)

# 内示を直せるロール（弥生の名寄せ・送品の消し込みと同じ事務担当者）
FORECAST_EDITOR_ROLES = ("order_handler", "president", "platform_admin")

_FORECASTS = SupabaseTableName.FORECASTS.value
_EVENTS = SupabaseTableName.FORECAST_EVENTS.value
_LINKS = SupabaseTableName.FORECAST_ORDER_LINKS.value
_ORDERS = SupabaseTableName.ORDERS.value
_COLUMNS = (
    "id, customer_id, product_id, extracted_product_name, period_start, period_end, "
    "quantity, desired_deadline, certainty, status, manually_edited_at, "
    "source_received_at"
)
_NOT_FOUND = "P0002"
_FORBIDDEN = "42501"
# 別の内示に結び付いている受注（link_forecast_order）
_CONFLICT = "P0001"
_INVALID = "22023"
# 結び付けの候補の数
_CANDIDATE_LIMIT = 30
# 候補を並べる前に読む受注の数（同じ顧客・製品の受注）
_CANDIDATE_FETCH_LIMIT = 500
_LINK_ORDER_COLUMNS = "order_number, status, quantity, deadline_date"


def _require_editor(tenant_id: str, user_id: str, client: Client) -> None:
    role = get_current_user_role(tenant_id, user_id, client)
    if role not in FORECAST_EDITOR_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"内示の変更は {'/'.join(FORECAST_EDITOR_ROLES)} のみ操作できます",
        )


def _names(
    client: Client, tenant_id: str, rows: list[dict[str, Any]]
) -> tuple[dict[int, str], dict[int, dict[str, Any]]]:
    customer_ids = sorted({int(r["customer_id"]) for r in rows if r.get("customer_id")})
    product_ids = sorted({int(r["product_id"]) for r in rows if r.get("product_id")})
    customers: dict[int, str] = {}
    products: dict[int, dict[str, Any]] = {}
    if customer_ids:
        result = (
            client.table(SupabaseTableName.CUSTOMERS.value)
            .select("id, name")
            .eq("tenant_id", tenant_id)
            .in_("id", customer_ids)
            .execute()
        )
        customers = {
            int(c["id"]): c["name"]
            for c in cast(list[dict[str, Any]], result.data or [])
        }
    if product_ids:
        result = (
            client.table(SupabaseTableName.PRODUCTS.value)
            .select("id, name, code")
            .eq("tenant_id", tenant_id)
            .in_("id", product_ids)
            .execute()
        )
        products = {
            int(p["id"]): p for p in cast(list[dict[str, Any]], result.data or [])
        }
    return customers, products


def _active_links(
    client: Client, tenant_id: str, forecast_id: int | None = None
) -> list[dict[str, Any]]:
    """外していない結び付けと、結び付けた受注（埋め込み `orders`）。"""

    def query():
        q = (
            client.table(_LINKS)
            .select(
                "id, forecast_id, order_id, method, rule, linked_at, "
                f"orders({_LINK_ORDER_COLUMNS})"
            )
            .eq("tenant_id", tenant_id)
            .is_("unlinked_at", "null")
        )
        if forecast_id is not None:
            q = q.eq("forecast_id", forecast_id)
        return q.order("id")

    return fetch_all_rows(query)


def _to_items(
    client: Client,
    tenant_id: str,
    rows: list[dict[str, Any]],
    events: list[dict[str, Any]],
    links: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    customers, products = _names(client, tenant_id, rows)
    today = datetime.now(JST).date()
    linked_orders: dict[int, list[dict[str, Any]]] = {}
    for link in links:
        linked_orders.setdefault(int(link["forecast_id"]), []).append(
            link.get("orders") or {}
        )
    items = []
    for row in rows:
        ordered_quantity, order_state = ordered_summary(
            row.get("quantity"), linked_orders.get(int(row["id"]), [])
        )
        product = (
            products.get(int(row["product_id"])) if row.get("product_id") else None
        )
        items.append(
            {
                **row,
                "customer_name": (
                    customers.get(int(row["customer_id"]))
                    if row.get("customer_id")
                    else None
                ),
                "product_name": product.get("name") if product else None,
                "product_code": product.get("code") if product else None,
                "pending_document": pending_document_value(row, events),
                "is_past": is_past_forecast(row, today),
                "ordered_quantity": ordered_quantity,
                "order_state": order_state,
            }
        )
    return items


@forecasts_router.get("", response_model=list[ForecastListItem])
def list_forecasts(
    tenant_id: str = Depends(get_current_tenant_id),
    client: Client = Depends(get_supabase_client),
):
    """内示の一覧（期間の早い順）。表示の切り替え（今月以降・過去・取り消し）は画面で行う。"""
    rows = fetch_all_rows(
        lambda: (
            client.table(_FORECASTS)
            .select(_COLUMNS)
            .eq("tenant_id", tenant_id)
            .order("id")
        )
    )
    # 注文書の値を並べるのは手で直した内示だけなので、反映しなかった履歴だけを読む
    events = (
        fetch_all_rows(
            lambda: (
                client.table(_EVENTS)
                .select("id, forecast_id, kind, after, created_at")
                .eq("tenant_id", tenant_id)
                .eq("kind", DOCUMENT_NOT_APPLIED)
                .order("id")
            )
        )
        if any(r.get("manually_edited_at") for r in rows)
        else []
    )
    links = _active_links(client, tenant_id) if rows else []
    items = _to_items(client, tenant_id, rows, events, links)
    items.sort(
        key=lambda i: (
            i.get("period_start") is None,
            str(i.get("period_start") or ""),
            i.get("customer_name") or "",
            i.get("product_code") or i.get("extracted_product_name") or "",
            i["id"],
        )
    )
    return items


def _get_detail(client: Client, tenant_id: str, forecast_id: int) -> dict[str, Any]:
    result = (
        client.table(_FORECASTS)
        .select(_COLUMNS)
        .eq("tenant_id", tenant_id)
        .eq("id", forecast_id)
        .execute()
    )
    rows = cast(list[dict[str, Any]], result.data or [])
    if not rows:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")

    events = cast(
        list[dict[str, Any]],
        client.table(_EVENTS)
        .select(
            "id, forecast_id, kind, before, after, source_attachment_id, actor_id, created_at"
        )
        .eq("tenant_id", tenant_id)
        .eq("forecast_id", forecast_id)
        .order("id")
        .execute()
        .data
        or [],
    )
    links = _active_links(client, tenant_id, forecast_id)
    [item] = _to_items(client, tenant_id, rows, events, links)

    lines = cast(
        list[dict[str, Any]],
        client.table(SupabaseTableName.ORDER_FORECASTS.value)
        .select("source_attachment_id, quantity, delivery_date")
        .eq("tenant_id", tenant_id)
        .eq("forecast_id", forecast_id)
        .execute()
        .data
        or [],
    )
    attachment_ids = sorted({str(line["source_attachment_id"]) for line in lines})
    attachments: dict[str, dict[str, Any]] = {}
    if attachment_ids:
        result = (
            client.table(SupabaseTableName.ORDER_ATTACHMENTS.value)
            .select("id, original_filename, storage_path, created_at")
            .eq("tenant_id", tenant_id)
            .in_("id", attachment_ids)
            .execute()
        )
        attachments = {
            str(a["id"]): a for a in cast(list[dict[str, Any]], result.data or [])
        }
    documents = summarize_documents(lines, attachments)

    # PDF のリンクはユーザー JWT で作る（order-attachments は所属で読める。#602）
    paths = [d["storage_path"] for d in documents if d.get("storage_path")]
    signed: dict[str, str] = {}
    if paths:
        try:
            signed = create_signed_urls(client, paths)
        except Exception:
            logger.warning("Failed to create signed URLs for forecast documents")

    return {
        **item,
        "documents": [
            {**d, "signed_url": signed.get(d.get("storage_path") or "")}
            for d in documents
        ],
        "events": _with_event_orders(client, tenant_id, list(reversed(events))),
        "links": [
            {
                "order_id": link["order_id"],
                "order_no": (link.get("orders") or {}).get("order_number"),
                "status": (link.get("orders") or {}).get("status"),
                "quantity": (link.get("orders") or {}).get("quantity"),
                "desired_deadline": (link.get("orders") or {}).get("deadline_date"),
                "method": link["method"],
                "rule": link.get("rule"),
                "linked_at": link["linked_at"],
            }
            for link in links
        ],
        "candidate_orders": _candidate_orders(client, tenant_id, rows[0]),
    }


def _with_event_orders(
    client: Client, tenant_id: str, events: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """履歴に手で操作したか・結び付けの受注の注文番号を付ける。"""
    order_ids = sorted(
        {
            int(order_id)
            for e in events
            if e.get("kind") in ("linked", "unlinked")
            for order_id in [
                (e.get("after") or {}).get("order_id")
                or (e.get("before") or {}).get("order_id")
            ]
            if isinstance(order_id, int)
        }
    )
    numbers: dict[int, str | None] = {}
    if order_ids:
        result = (
            client.table(_ORDERS)
            .select("id, order_number")
            .eq("tenant_id", tenant_id)
            .in_("id", order_ids)
            .execute()
        )
        numbers = {
            int(o["id"]): o.get("order_number")
            for o in cast(list[dict[str, Any]], result.data or [])
        }
    enriched = []
    for e in events:
        order_id = (e.get("after") or {}).get("order_id") or (
            e.get("before") or {}
        ).get("order_id")
        enriched.append(
            {
                **e,
                "by_user": e.get("actor_id") is not None,
                "order_no": (
                    numbers.get(order_id)
                    if e.get("kind") in ("linked", "unlinked")
                    and isinstance(order_id, int)
                    else None
                ),
            }
        )
    return enriched


def _candidate_orders(
    client: Client, tenant_id: str, forecast: dict[str, Any]
) -> list[dict[str, Any]]:
    """結び付けの候補: 同じ顧客（製品が決まっていれば同じ製品）の、取り消していない生産の受注で、どの内示にも
    結び付いていないもの。製品が決まっていない内示は、希望納期が期間に入る受注だけにする（顧客の全受注になるため）。
    取り消した内示には出さない。
    """
    if forecast.get("status") == "canceled" or not forecast.get("customer_id"):
        return []
    if not forecast.get("product_id") and not forecast.get("period_start"):
        return []

    query = (
        client.table(_ORDERS)
        .select("id, order_number, status, quantity, deadline_date")
        .eq("tenant_id", tenant_id)
        .eq("customer_id", forecast["customer_id"])
        .eq("order_type", "production")
        .neq("status", "canceled")
    )
    if forecast.get("product_id"):
        query = query.eq("product_id", forecast["product_id"])
    else:
        query = query.gte("deadline_date", str(forecast["period_start"])).lt(
            "deadline_date", _month_after(str(forecast["period_end"]))
        )
    orders = cast(
        list[dict[str, Any]],
        query.order("deadline_date", desc=True)
        .order("id", desc=True)
        .limit(_CANDIDATE_FETCH_LIMIT)
        .execute()
        .data
        or [],
    )
    if not orders:
        return []

    linked = {
        int(link["order_id"])
        for link in cast(
            list[dict[str, Any]],
            client.table(_LINKS)
            .select("order_id")
            .eq("tenant_id", tenant_id)
            .is_("unlinked_at", "null")
            .in_("order_id", [int(o["id"]) for o in orders])
            .execute()
            .data
            or [],
        )
    }
    ranked = rank_candidate_orders(
        forecast, [o for o in orders if int(o["id"]) not in linked]
    )
    return [
        {
            "order_id": o["id"],
            "order_no": o.get("order_number"),
            "status": o["status"],
            "quantity": o.get("quantity"),
            "desired_deadline": o.get("deadline_date"),
            "in_period": o["in_period"],
        }
        for o in ranked[:_CANDIDATE_LIMIT]
    ]


def _month_after(month_start: str) -> str:
    """月の1日（"YYYY-MM-01"）の翌月の1日。"""
    year, month = int(month_start[:4]), int(month_start[5:7])
    year, month = (year + 1, 1) if month == 12 else (year, month + 1)
    return f"{year:04d}-{month:02d}-01"


@forecasts_router.get("/{forecast_id}", response_model=ForecastDetail)
def get_forecast(
    forecast_id: int,
    tenant_id: str = Depends(get_current_tenant_id),
    client: Client = Depends(get_supabase_client),
):
    """内示の詳細。注文書・履歴は新しい順。"""
    return _get_detail(client, tenant_id, forecast_id)


def _call_rpc(client: Client, name: str, params: dict[str, Any]) -> None:
    """内示を書き換える RPC を呼ぶ。RPC が所属・ロール・テナントを確かめる。

    P0002 → 404、42501 → 403、P0001（別の内示に結び付いている受注）→ 409、22023（修理等の受注）→ 422。
    """
    try:
        result = client.rpc(name, params).execute()
    except APIError as exc:
        if exc.code == _NOT_FOUND:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Not found"
            ) from None
        if exc.code == _FORBIDDEN:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden"
            ) from None
        if exc.code == _CONFLICT:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "error": "order_linked_to_another_forecast",
                    "message": "この受注は別の内示に結び付いています",
                },
            ) from None
        if exc.code == _INVALID:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="この受注は内示に結び付けられません",
            ) from None
        raise
    if not result.data:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")


@forecasts_router.patch("/{forecast_id}", response_model=ForecastDetail)
def update_forecast(
    forecast_id: int,
    body: ForecastUpdate,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """数量・希望納期を直す。直した内示は以後の注文書で上書きしない。"""
    _require_editor(tenant_id, user_id, client)
    _call_rpc(
        client,
        "update_forecast_values",
        {
            "p_tenant_id": tenant_id,
            "p_forecast_id": forecast_id,
            "p_quantity": body.quantity,
            "p_desired_deadline": (
                body.desired_deadline.isoformat() if body.desired_deadline else None
            ),
        },
    )
    return _get_detail(client, tenant_id, forecast_id)


def _set_status(
    client: Client, tenant_id: str, user_id: str, forecast_id: int, new_status: str
) -> dict[str, Any]:
    _require_editor(tenant_id, user_id, client)
    _call_rpc(
        client,
        "set_forecast_status",
        {
            "p_tenant_id": tenant_id,
            "p_forecast_id": forecast_id,
            "p_status": new_status,
        },
    )
    return _get_detail(client, tenant_id, forecast_id)


@forecasts_router.post("/{forecast_id}/cancel", response_model=ForecastDetail)
def cancel_forecast(
    forecast_id: int,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """取り消す。取り消した内示は注文書で更新しない。"""
    return _set_status(client, tenant_id, user_id, forecast_id, "canceled")


@forecasts_router.post("/{forecast_id}/reopen", response_model=ForecastDetail)
def reopen_forecast(
    forecast_id: int,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """取り消しを解除する。"""
    return _set_status(client, tenant_id, user_id, forecast_id, "open")


@forecasts_router.post("/{forecast_id}/links", response_model=ForecastDetail)
def link_order(
    forecast_id: int,
    body: ForecastLinkCreate,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """受注を内示に結び付ける。別の内示に結び付いている受注は 409（「受注にする」で作った受注の自動の結び付けは付け替える）。"""
    _require_editor(tenant_id, user_id, client)
    _call_rpc(
        client,
        "link_forecast_order",
        {
            "p_tenant_id": tenant_id,
            "p_forecast_id": forecast_id,
            "p_order_id": body.order_id,
            "p_method": body.method,
        },
    )
    return _get_detail(client, tenant_id, forecast_id)


@forecasts_router.delete(
    "/{forecast_id}/links/{order_id}", response_model=ForecastDetail
)
def unlink_order(
    forecast_id: int,
    order_id: int,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """結び付けを外す。手で外した組み合わせは自動で結び付け直さない。"""
    _require_editor(tenant_id, user_id, client)
    _call_rpc(
        client,
        "unlink_forecast_order",
        {
            "p_tenant_id": tenant_id,
            "p_forecast_id": forecast_id,
            "p_order_id": order_id,
        },
    )
    return _get_detail(client, tenant_id, forecast_id)
