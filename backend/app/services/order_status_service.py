# services/order_status_service.py
"""orders.status の遷移バリデーション (Issue #324)。

draft -> pending_approval -> confirmed -> completed / canceled の順方向のみを
許可する。差し戻し pending_approval -> draft のみ例外的に許可する
（実際の却下APIは別Issueで実装）。

confirmed からは in_progress (生産中) と shipped (送品済み) へ遷移できる。
in_progress は着手日（scheduling_start_date、無ければ最早工程の start_datetime）
の到来に応じて cron が自動で付与し、着手日が未来へ戻ると in_progress -> confirmed
の巻き戻しも cron が行う（Issue #400）。manufactured (製造完了) は日報で外観検査が
終わった注文に割り付けの再計算が自動で付け、未完了に戻れば in_progress へ戻す
（RPC `apply_manufactured_orders`、Issue #823）。shipped は実質的な終端で、以降の順方向
遷移は無い。

例外として、トライアル運用中に溜まった「納期超過の下書き」を後片付けする
管理者操作（Issue #367）だけは draft -> shipped の遷移を行う。これは通常の
遷移表（`ORDER_STATUS_TRANSITIONS`）では許可されず、`is_overdue_draft()` で
対象を判定したうえで専用エンドポイントからのみ実行される。
"""

from datetime import date

ORDER_STATUS_TRANSITIONS: dict[str, set[str]] = {
    "draft": {"pending_approval"},
    "pending_approval": {"draft", "confirmed"},
    "confirmed": {"in_progress", "manufactured", "completed", "canceled", "shipped"},
    "in_progress": {"confirmed", "manufactured", "completed", "canceled", "shipped"},
    "manufactured": {"in_progress", "completed", "canceled", "shipped"},
    "shipped": set(),
    "completed": set(),
    "canceled": set(),
}


class InvalidOrderStatusTransitionError(ValueError):
    """許可されていない orders.status 遷移が要求された場合に送出する"""

    def __init__(self, current_status: str | None, new_status: str):
        self.current_status = current_status
        self.new_status = new_status
        super().__init__(
            f"ステータスを {current_status!r} から {new_status!r} へ変更することはできません"
        )


def validate_order_status_transition(
    current_status: str | None, new_status: str
) -> None:
    """current_status から new_status への遷移が許可されているか検証する。

    Raises:
        InvalidOrderStatusTransitionError: 許可されていない遷移の場合
    """
    allowed = ORDER_STATUS_TRANSITIONS.get(current_status or "", set())
    if new_status not in allowed:
        raise InvalidOrderStatusTransitionError(current_status, new_status)


def is_overdue_draft(
    status: str | None, deadline_date: str | None, today: date
) -> bool:
    """納期を過ぎたまま残っている下書き受注か判定する（Issue #367）。

    後片付け用の draft -> shipped 経路の対象抽出に使う。対象は
    「status == 'draft' かつ 納期設定済み かつ 納期 < today」に限定する。
    納期が不正な文字列の場合は対象外（False）とする。
    """
    if status != "draft":
        return False
    if not deadline_date:
        return False
    try:
        return date.fromisoformat(deadline_date[:10]) < today
    except ValueError:
        return False
