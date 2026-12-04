"""
Integration テスト: 注文書の内示を受注にせず保存する (Issue #676)、内示へ反映する (Issue #726)

取り込みの `_process_line_items()` を実 Supabase に対して呼び、内示の明細が `orders` に
起票されず、RPC `replace_order_forecasts` で注文書ごとに `order_forecasts` へ保存されることを
確かめる。あわせて RLS（テナントのメンバーは読めるが書けない）と FK の ON DELETE を確かめる。

Claude API には依存しない（抽出済みの明細を直接渡す）。

実行:
  supabase start
  cd backend && pytest __tests__/integration/test_order_forecasts.py -v --run-integration
"""

import uuid
from typing import Any, cast

import pytest
from app.services.pdf_order_parsing_service import _process_line_items
from postgrest.exceptions import APIError

_NEXT_MONTH = {
    "product_name_raw": "FILTER COMP",
    "product_number_raw": "FC-676",
    "quantity": 36000,
    "delivery_date": None,
    "line_order_no": None,
    "certainty": "forecast",
    "forecast_period_start": "2026-11",
    "forecast_period_end": "2026-11",
}
_QUARTER = {
    **_NEXT_MONTH,
    "quantity": 39600,
    "certainty": "forecast_tentative",
    "forecast_period_start": "2027-01",
    "forecast_period_end": "2027-03",
}


def _rows(result: Any) -> list[dict[str, Any]]:
    return cast(list[dict[str, Any]], result.data or [])


@pytest.fixture()
def forecast_fixture(admin_db, auth_user_id):
    tenants = {
        key: _rows(
            admin_db.table("tenants")
            .insert({"name": f"integration order forecasts ({key}) {uuid.uuid4()}"})
            .execute()
        )[0]["id"]
        for key in ("own", "other")
    }
    # 内示を直せるロール（Issue #728）
    admin_db.table("organization_members").insert(
        {"user_id": auth_user_id, "tenant_id": tenants["own"], "role": "order_handler"}
    ).execute()
    customer_id = _rows(
        admin_db.table("customers")
        .insert({"tenant_id": tenants["own"], "name": "integration forecast customer"})
        .execute()
    )[0]["id"]
    product_id = _rows(
        admin_db.table("products")
        .insert(
            {"tenant_id": tenants["own"], "name": "FILTER COMP φ10.6", "code": "FC-676"}
        )
        .execute()
    )[0]["id"]

    def staging(
        tenant_key: str = "own",
        *,
        with_customer: bool = True,
        received_at: str | None = None,
    ) -> dict[str, Any]:
        tenant_id = tenants[tenant_key]
        extra = {"created_at": received_at} if received_at else {}
        return _rows(
            admin_db.table("order_attachments")
            .insert(
                {
                    **extra,
                    "tenant_id": tenant_id,
                    "customer_id": (
                        customer_id if tenant_key == "own" and with_customer else None
                    ),
                    "order_id": None,
                    "storage_path": f"{tenant_id}/inbox/{uuid.uuid4()}/order.pdf",
                    "original_filename": "order.pdf",
                    "content_type": "application/pdf",
                    "size_bytes": 1234,
                    "parse_status": "pending",
                    "source_raw": "integration forecast",
                }
            )
            .execute()
        )[0]

    yield {
        "tenants": tenants,
        "customer_id": customer_id,
        "product_id": product_id,
        "staging": staging,
    }

    for tenant_id in tenants.values():
        # forecast_events は forecasts の、order_forecasts は order_attachments の ON DELETE CASCADE で消える
        admin_db.table("forecasts").delete().eq("tenant_id", tenant_id).execute()
        admin_db.table("order_parse_log").delete().eq("tenant_id", tenant_id).execute()
        admin_db.table("orders").delete().eq("tenant_id", tenant_id).execute()
        admin_db.table("order_attachments").delete().eq(
            "tenant_id", tenant_id
        ).execute()
    admin_db.table("products").delete().eq("tenant_id", tenants["own"]).execute()
    admin_db.table("customers").delete().eq("tenant_id", tenants["own"]).execute()
    admin_db.table("organization_members").delete().eq("user_id", auth_user_id).eq(
        "tenant_id", tenants["own"]
    ).execute()
    for tenant_id in tenants.values():
        admin_db.table("tenants").delete().eq("id", tenant_id).execute()


def _forecasts(admin_db, tenant_id: str) -> list[dict[str, Any]]:
    return _rows(
        admin_db.table("order_forecasts")
        .select(
            "source_attachment_id, line_index, customer_id, product_id, "
            "extracted_product_name, period_start, period_end, quantity, certainty"
        )
        .eq("tenant_id", tenant_id)
        .order("line_index")
        .execute()
    )


def _replace(client, tenant_id: str, attachment_id: str, rows: list[dict[str, Any]]):
    return client.rpc(
        "replace_order_forecasts",
        {
            "p_tenant_id": tenant_id,
            "p_attachment_id": attachment_id,
            "p_customer_id": None,
            "p_rows": rows,
        },
    ).execute()


@pytest.mark.integration
class TestRecordForecasts:
    def test_forecast_lines_are_saved_and_not_created_as_orders(
        self, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        row = forecast_fixture["staging"]()

        created = _process_line_items(
            admin_db, row, [_NEXT_MONTH, _QUARTER], None, None
        )

        assert created == 0
        assert (
            _rows(admin_db.table("orders").select("id").eq("tenant_id", own).execute())
            == []
        )
        assert _forecasts(admin_db, own) == [
            {
                "source_attachment_id": row["id"],
                "line_index": 0,
                "customer_id": forecast_fixture["customer_id"],
                "product_id": forecast_fixture["product_id"],
                "extracted_product_name": "FILTER COMP",
                "period_start": "2026-11-01",
                "period_end": "2026-11-01",
                "quantity": 36000,
                "certainty": "forecast",
            },
            {
                "source_attachment_id": row["id"],
                "line_index": 1,
                "customer_id": forecast_fixture["customer_id"],
                "product_id": forecast_fixture["product_id"],
                "extracted_product_name": "FILTER COMP",
                "period_start": "2027-01-01",
                "period_end": "2027-03-01",
                "quantity": 39600,
                "certainty": "forecast_tentative",
            },
        ]
        reasons = [
            r["reason"]
            for r in _rows(
                admin_db.table("order_parse_log")
                .select("reason")
                .eq("order_attachment_id", row["id"])
                .execute()
            )
        ]
        assert reasons == ["forecast_recorded"]

    def test_reprocessing_the_same_document_replaces_its_forecasts(
        self, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        row = forecast_fixture["staging"]()
        _process_line_items(admin_db, row, [_NEXT_MONTH, _QUARTER], None, None)

        _process_line_items(admin_db, row, [{**_NEXT_MONTH, "quantity": 0}], None, None)

        assert [
            (f["line_index"], f["quantity"]) for f in _forecasts(admin_db, own)
        ] == [(0, 0)]

    def test_each_document_keeps_its_own_forecasts(self, admin_db, forecast_fixture):
        """前回比のため、前の注文書の内示は残す。"""
        own = forecast_fixture["tenants"]["own"]
        first = forecast_fixture["staging"]()
        second = forecast_fixture["staging"]()

        _process_line_items(admin_db, first, [_NEXT_MONTH], None, None)
        _process_line_items(
            admin_db, second, [{**_NEXT_MONTH, "quantity": 32000}], None, None
        )

        stored = {
            f["source_attachment_id"]: f["quantity"] for f in _forecasts(admin_db, own)
        }
        assert stored == {first["id"]: 36000, second["id"]: 32000}

    def test_deleting_product_keeps_forecast_with_null_product(
        self, admin_db, forecast_fixture
    ):
        """重複製品の統合で統合元が消えても内示は残る（ON DELETE SET NULL）。"""
        own = forecast_fixture["tenants"]["own"]
        row = forecast_fixture["staging"]()
        _process_line_items(admin_db, row, [_NEXT_MONTH], None, None)

        admin_db.table("products").delete().eq(
            "id", forecast_fixture["product_id"]
        ).execute()

        [forecast] = _forecasts(admin_db, own)
        assert forecast["product_id"] is None
        assert forecast["extracted_product_name"] == "FILTER COMP"

    def test_rpc_rejects_attachment_of_other_tenant(self, admin_db, forecast_fixture):
        own = forecast_fixture["tenants"]["own"]
        other_row = forecast_fixture["staging"]("other")

        with pytest.raises(APIError):
            _replace(admin_db, own, other_row["id"], [])

    def test_rpc_rejects_invalid_period(self, admin_db, forecast_fixture):
        """期間は月の1日で、開始と終了が揃っている（取り込み側で正規化してから渡す）。"""
        own = forecast_fixture["tenants"]["own"]
        row = forecast_fixture["staging"]()
        base = {"line_index": 0, "quantity": 1, "certainty": "forecast"}

        for period in (
            {"period_start": "2026-11-15", "period_end": "2026-11-15"},
            {"period_start": "2026-11-01", "period_end": None},
            {"period_start": "2026-12-01", "period_end": "2026-11-01"},
        ):
            with pytest.raises(APIError):
                _replace(admin_db, own, row["id"], [{**base, **period}])
        assert _forecasts(admin_db, own) == []


@pytest.mark.integration
class TestOrderForecastsRls:
    def _seed(self, admin_db, forecast_fixture) -> None:
        for key in ("own", "other"):
            row = forecast_fixture["staging"](key)
            _replace(
                admin_db,
                forecast_fixture["tenants"][key],
                row["id"],
                [
                    {
                        "line_index": 0,
                        "extracted_product_name": f"P-{key}",
                        "quantity": 1,
                        "certainty": "forecast",
                    }
                ],
            )

    def test_user_jwt_sees_only_own_tenant(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        self._seed(admin_db, forecast_fixture)
        tenants = forecast_fixture["tenants"]

        visible = _rows(
            real_supabase_client.table("order_forecasts")
            .select("tenant_id, extracted_product_name")
            .in_("tenant_id", [tenants["own"], tenants["other"]])
            .execute()
        )

        assert visible == [
            {"tenant_id": tenants["own"], "extracted_product_name": "P-own"}
        ]

    def test_user_jwt_cannot_write(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        self._seed(admin_db, forecast_fixture)
        own = forecast_fixture["tenants"]["own"]

        deleted = _rows(
            real_supabase_client.table("order_forecasts")
            .delete()
            .eq("tenant_id", own)
            .execute()
        )
        assert deleted == []
        assert len(_forecasts(admin_db, own)) == 1

        row = forecast_fixture["staging"]()
        with pytest.raises(APIError):
            _replace(real_supabase_client, own, row["id"], [])


_FORECAST_COLUMNS = (
    "id, customer_id, product_id, extracted_product_name, period_start, period_end, "
    "quantity, desired_deadline, certainty, status, source_attachment_id"
)


def _reflected(admin_db, tenant_id: str) -> list[dict[str, Any]]:
    return _rows(
        admin_db.table("forecasts")
        .select(_FORECAST_COLUMNS)
        .eq("tenant_id", tenant_id)
        .order("id")
        .execute()
    )


def _events(admin_db, forecast_id: int) -> list[dict[str, Any]]:
    return _rows(
        admin_db.table("forecast_events")
        .select("kind, source_attachment_id, before, after")
        .eq("forecast_id", forecast_id)
        .order("id")
        .execute()
    )


def _line_links(admin_db, attachment_id: str) -> list[int | None]:
    return [
        r["forecast_id"]
        for r in _rows(
            admin_db.table("order_forecasts")
            .select("forecast_id")
            .eq("source_attachment_id", attachment_id)
            .order("line_index")
            .execute()
        )
    ]


@pytest.mark.integration
class TestReflectForecasts:
    """注文書の明細を顧客 × 製品 × 期間の内示へ反映する（Issue #726）。"""

    def test_documents_are_reflected_into_one_forecast_per_unit(
        self, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        first = forecast_fixture["staging"](received_at="2026-10-01T00:00:00+00:00")
        second = forecast_fixture["staging"](received_at="2026-11-01T00:00:00+00:00")

        _process_line_items(admin_db, first, [_NEXT_MONTH, _QUARTER], None, None)
        _process_line_items(
            admin_db, second, [{**_NEXT_MONTH, "quantity": 32000}], None, None
        )

        next_month, quarter = _reflected(admin_db, own)
        assert next_month == {
            "id": next_month["id"],
            "customer_id": forecast_fixture["customer_id"],
            "product_id": forecast_fixture["product_id"],
            "extracted_product_name": "FILTER COMP",
            "period_start": "2026-11-01",
            "period_end": "2026-11-01",
            "quantity": 32000,
            "desired_deadline": None,
            "certainty": "forecast",
            "status": "open",
            "source_attachment_id": second["id"],
        }
        # 複数の月をまとめた内示は月に分けない
        assert (
            quarter["period_start"],
            quarter["period_end"],
            quarter["quantity"],
        ) == (
            "2027-01-01",
            "2027-03-01",
            39600,
        )
        assert _events(admin_db, next_month["id"]) == [
            {
                "kind": "created_from_document",
                "source_attachment_id": first["id"],
                "before": None,
                "after": {
                    "quantity": 36000,
                    "desired_deadline": None,
                    "certainty": "forecast",
                },
            },
            {
                "kind": "updated_from_document",
                "source_attachment_id": second["id"],
                "before": {
                    "quantity": 36000,
                    "desired_deadline": None,
                    "certainty": "forecast",
                },
                "after": {
                    "quantity": 32000,
                    "desired_deadline": None,
                    "certainty": "forecast",
                },
            },
        ]
        assert _line_links(admin_db, first["id"]) == [next_month["id"], quarter["id"]]
        assert _line_links(admin_db, second["id"]) == [next_month["id"]]

    def test_reprocessing_the_same_document_does_not_add_events(
        self, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        row = forecast_fixture["staging"]()

        _process_line_items(admin_db, row, [_NEXT_MONTH], None, None)
        _process_line_items(admin_db, row, [_NEXT_MONTH], None, None)

        [forecast] = _reflected(admin_db, own)
        assert [e["kind"] for e in _events(admin_db, forecast["id"])] == [
            "created_from_document"
        ]
        assert _line_links(admin_db, row["id"]) == [forecast["id"]]

    def test_manually_edited_forecast_is_not_overwritten(
        self, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        first = forecast_fixture["staging"](received_at="2026-10-01T00:00:00+00:00")
        second = forecast_fixture["staging"](received_at="2026-11-01T00:00:00+00:00")
        _process_line_items(admin_db, first, [_NEXT_MONTH], None, None)
        [forecast] = _reflected(admin_db, own)
        admin_db.table("forecasts").update(
            {"quantity": 30000, "manually_edited_at": "2026-10-15T00:00:00+00:00"}
        ).eq("id", forecast["id"]).execute()

        for _ in range(2):  # 処理し直しても履歴を重ねない
            _process_line_items(
                admin_db, second, [{**_NEXT_MONTH, "quantity": 32000}], None, None
            )

        [kept] = _reflected(admin_db, own)
        assert (kept["quantity"], kept["source_attachment_id"]) == (30000, first["id"])
        assert _events(admin_db, forecast["id"])[1:] == [
            {
                "kind": "document_not_applied",
                "source_attachment_id": second["id"],
                "before": {
                    "quantity": 30000,
                    "desired_deadline": None,
                    "certainty": "forecast",
                },
                "after": {
                    "quantity": 32000,
                    "desired_deadline": None,
                    "certainty": "forecast",
                },
            }
        ]
        # 反映しなかった注文書の明細も内示に結び付ける（画面で並べて見せるため）
        assert _line_links(admin_db, second["id"]) == [forecast["id"]]

    def test_canceled_forecast_is_not_updated(self, admin_db, forecast_fixture):
        own = forecast_fixture["tenants"]["own"]
        first = forecast_fixture["staging"](received_at="2026-10-01T00:00:00+00:00")
        second = forecast_fixture["staging"](received_at="2026-11-01T00:00:00+00:00")
        _process_line_items(admin_db, first, [_NEXT_MONTH], None, None)
        [forecast] = _reflected(admin_db, own)
        admin_db.table("forecasts").update({"status": "canceled"}).eq(
            "id", forecast["id"]
        ).execute()

        _process_line_items(
            admin_db, second, [{**_NEXT_MONTH, "quantity": 32000}], None, None
        )

        [kept] = _reflected(admin_db, own)
        assert (kept["status"], kept["quantity"]) == ("canceled", 36000)
        assert _events(admin_db, forecast["id"])[-1]["kind"] == "document_not_applied"

    def test_older_document_does_not_overwrite_newer_values(
        self, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        older = forecast_fixture["staging"](received_at="2026-10-01T00:00:00+00:00")
        newer = forecast_fixture["staging"](received_at="2026-11-01T00:00:00+00:00")

        _process_line_items(
            admin_db, newer, [{**_NEXT_MONTH, "quantity": 32000}], None, None
        )
        _process_line_items(admin_db, older, [_NEXT_MONTH], None, None)

        [forecast] = _reflected(admin_db, own)
        assert (forecast["quantity"], forecast["source_attachment_id"]) == (
            32000,
            newer["id"],
        )

    def test_lines_of_the_same_unit_are_summed(self, admin_db, forecast_fixture):
        """同じ注文書の同じ単位の明細は数量を合計し、希望納期は最も早い日にする。"""
        own = forecast_fixture["tenants"]["own"]
        row = forecast_fixture["staging"]()
        december = {
            **_NEXT_MONTH,
            "forecast_period_start": "2026-12",
            "forecast_period_end": "2026-12",
        }

        _process_line_items(
            admin_db,
            row,
            [
                {
                    **december,
                    "quantity": 200,
                    "delivery_date": "2026-12-14",
                    "certainty": "forecast_tentative",
                },
                {**december, "quantity": 100, "delivery_date": "2026-12-07"},
            ],
            None,
            None,
        )

        [forecast] = _reflected(admin_db, own)
        assert (
            forecast["quantity"],
            forecast["desired_deadline"],
            forecast["certainty"],
        ) == (300, "2026-12-07", "forecast")
        assert _line_links(admin_db, row["id"]) == [forecast["id"], forecast["id"]]

    def test_zero_quantity_does_not_create_but_updates(
        self, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        first = forecast_fixture["staging"](received_at="2026-10-01T00:00:00+00:00")
        second = forecast_fixture["staging"](received_at="2026-11-01T00:00:00+00:00")

        _process_line_items(
            admin_db, first, [{**_QUARTER, "quantity": 0}, _NEXT_MONTH], None, None
        )
        _process_line_items(
            admin_db, second, [{**_NEXT_MONTH, "quantity": 0}], None, None
        )

        [forecast] = _reflected(admin_db, own)
        assert (forecast["period_start"], forecast["quantity"]) == ("2026-11-01", 0)
        assert _line_links(admin_db, first["id"]) == [None, forecast["id"]]

    def test_unmatched_product_is_keyed_by_normalized_name(
        self, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        first = forecast_fixture["staging"](received_at="2026-10-01T00:00:00+00:00")
        second = forecast_fixture["staging"](received_at="2026-11-01T00:00:00+00:00")
        unmatched = {
            **_NEXT_MONTH,
            "product_name_raw": "Unknown  Part 726",
            "product_number_raw": None,
        }

        _process_line_items(admin_db, first, [unmatched], None, None)
        _process_line_items(
            admin_db,
            second,
            [{**unmatched, "product_name_raw": " UNKNOWN　part 726", "quantity": 1}],
            None,
            None,
        )

        [forecast] = _reflected(admin_db, own)
        assert forecast["product_id"] is None
        assert (forecast["extracted_product_name"], forecast["quantity"]) == (
            "UNKNOWN　part 726",
            1,
        )

    def test_unknown_customer_forecasts_are_not_merged(
        self, admin_db, forecast_fixture
    ):
        """顧客不明の注文書は別の顧客の内示かもしれないので、注文書の明細ごとの内示にする。"""
        own = forecast_fixture["tenants"]["own"]
        first = forecast_fixture["staging"](with_customer=False)
        second = forecast_fixture["staging"](with_customer=False)

        _process_line_items(admin_db, first, [_NEXT_MONTH], None, None)
        _process_line_items(admin_db, second, [_NEXT_MONTH], None, None)
        _process_line_items(admin_db, second, [_NEXT_MONTH], None, None)

        forecasts = _reflected(admin_db, own)
        assert [f["customer_id"] for f in forecasts] == [None, None]
        assert {f["source_attachment_id"] for f in forecasts} == {
            first["id"],
            second["id"],
        }

    def test_deleting_product_and_customer_keeps_forecast(
        self, admin_db, forecast_fixture
    ):
        """重複製品・重複顧客の統合で統合元が消えても内示は残る（ON DELETE SET NULL）。"""
        own = forecast_fixture["tenants"]["own"]
        row = forecast_fixture["staging"]()
        _process_line_items(admin_db, row, [_NEXT_MONTH], None, None)

        admin_db.table("products").delete().eq(
            "id", forecast_fixture["product_id"]
        ).execute()

        [forecast] = _reflected(admin_db, own)
        assert forecast["product_id"] is None
        assert forecast["extracted_product_name"] == "FILTER COMP"


@pytest.mark.integration
class TestForecastsRls:
    def _seed(self, admin_db, forecast_fixture) -> None:
        for key in ("own", "other"):
            row = forecast_fixture["staging"](key)
            _replace(
                admin_db,
                forecast_fixture["tenants"][key],
                row["id"],
                [
                    {
                        "line_index": 0,
                        "extracted_product_name": f"P-{key}",
                        "quantity": 1,
                        "certainty": "forecast",
                    }
                ],
            )

    def test_user_jwt_sees_only_own_tenant(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        self._seed(admin_db, forecast_fixture)
        tenants = forecast_fixture["tenants"]

        visible = _rows(
            real_supabase_client.table("forecasts")
            .select("tenant_id, extracted_product_name")
            .in_("tenant_id", [tenants["own"], tenants["other"]])
            .execute()
        )
        events = _rows(
            real_supabase_client.table("forecast_events")
            .select("tenant_id")
            .in_("tenant_id", [tenants["own"], tenants["other"]])
            .execute()
        )

        assert visible == [
            {"tenant_id": tenants["own"], "extracted_product_name": "P-own"}
        ]
        assert events == [{"tenant_id": tenants["own"]}]

    def test_user_jwt_cannot_write(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        self._seed(admin_db, forecast_fixture)
        own = forecast_fixture["tenants"]["own"]

        updated = _rows(
            real_supabase_client.table("forecasts")
            .update({"quantity": 999})
            .eq("tenant_id", own)
            .execute()
        )
        assert updated == []
        assert [f["quantity"] for f in _reflected(admin_db, own)] == [1]

        row = forecast_fixture["staging"]()
        with pytest.raises(APIError):
            real_supabase_client.rpc(
                "reflect_order_forecasts",
                {"p_tenant_id": own, "p_attachment_id": row["id"]},
            ).execute()


@pytest.mark.integration
class TestForecastManualEdits:
    """内示を画面から直す・取り消す RPC（Issue #728）。ユーザー JWT で呼ぶ。"""

    def _forecast(self, admin_db, forecast_fixture, received_at: str) -> dict[str, Any]:
        row = forecast_fixture["staging"](received_at=received_at)
        _process_line_items(admin_db, row, [_NEXT_MONTH], None, None)
        return _reflected(admin_db, forecast_fixture["tenants"]["own"])[0]

    def test_manual_values_are_kept_and_next_document_is_shown(
        self, real_supabase_client, admin_db, auth_user_id, forecast_fixture
    ):
        from app.routers.transaction.forecasts import _get_detail, list_forecasts

        own = forecast_fixture["tenants"]["own"]
        forecast = self._forecast(
            admin_db, forecast_fixture, "2026-10-01T00:00:00+00:00"
        )

        updated = _rows(
            real_supabase_client.rpc(
                "update_forecast_values",
                {
                    "p_tenant_id": own,
                    "p_forecast_id": forecast["id"],
                    "p_quantity": 30000,
                    "p_desired_deadline": "2026-11-20",
                },
            ).execute()
        )
        assert (updated[0]["quantity"], updated[0]["desired_deadline"]) == (
            30000,
            "2026-11-20",
        )
        assert updated[0]["manually_edited_by"] == auth_user_id

        later = forecast_fixture["staging"](received_at="2099-01-01T00:00:00+00:00")
        _process_line_items(
            admin_db, later, [{**_NEXT_MONTH, "quantity": 32000}], None, None
        )

        [kept] = _reflected(admin_db, own)
        assert kept["quantity"] == 30000

        # ルーターの読み出し（列名・埋め込み）を実 DB で確かめる
        [item] = list_forecasts(tenant_id=own, client=real_supabase_client)
        assert item["customer_name"] == "integration forecast customer"
        assert item["pending_document"]["quantity"] == 32000
        detail = _get_detail(real_supabase_client, own, forecast["id"])
        assert [e["kind"] for e in detail["events"]] == [
            "document_not_applied",
            "manually_updated",
            "created_from_document",
        ]
        assert detail["events"][1]["by_user"] is True
        assert detail["events"][1]["before"] == {
            "quantity": 36000,
            "desired_deadline": None,
        }
        assert [d["attachment_id"] for d in detail["documents"]] == [
            later["id"],
            forecast["source_attachment_id"],
        ]

    def test_same_values_do_not_mark_as_edited(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        forecast = self._forecast(
            admin_db, forecast_fixture, "2026-10-01T00:00:00+00:00"
        )

        real_supabase_client.rpc(
            "update_forecast_values",
            {
                "p_tenant_id": forecast_fixture["tenants"]["own"],
                "p_forecast_id": forecast["id"],
                "p_quantity": 36000,
                "p_desired_deadline": None,
            },
        ).execute()

        assert [e["kind"] for e in _events(admin_db, forecast["id"])] == [
            "created_from_document"
        ]

    def test_cancel_and_reopen(self, real_supabase_client, admin_db, forecast_fixture):
        forecast = self._forecast(
            admin_db, forecast_fixture, "2026-10-01T00:00:00+00:00"
        )

        for new_status in ("canceled", "canceled", "open"):
            real_supabase_client.rpc(
                "set_forecast_status",
                {
                    "p_tenant_id": forecast_fixture["tenants"]["own"],
                    "p_forecast_id": forecast["id"],
                    "p_status": new_status,
                },
            ).execute()

        events = _events(admin_db, forecast["id"])
        assert [e["kind"] for e in events] == [
            "created_from_document",
            "canceled",
            "reopened",
        ]
        # 取り消し・解除は手直しではない（解除すれば次の注文書から反映する）
        [reopened] = _reflected(admin_db, forecast_fixture["tenants"]["own"])
        assert reopened["status"] == "open"
        manual = _rows(
            admin_db.table("forecasts")
            .select("manually_edited_at")
            .eq("id", forecast["id"])
            .execute()
        )
        assert manual == [{"manually_edited_at": None}]

    def test_other_tenant_forecast_is_not_found(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        other = forecast_fixture["tenants"]["other"]
        row = forecast_fixture["staging"]("other")
        _replace(
            admin_db,
            other,
            row["id"],
            [
                {
                    "line_index": 0,
                    "extracted_product_name": "P",
                    "quantity": 1,
                    "certainty": "forecast",
                }
            ],
        )
        [forecast] = _reflected(admin_db, other)

        own = forecast_fixture["tenants"]["own"]
        calls = (
            ("update_forecast_values", {"p_quantity": 0, "p_desired_deadline": None}),
            ("set_forecast_status", {"p_status": "canceled"}),
        )
        for name, params in calls:
            # 所属するテナントを渡しても、別テナントの内示は見つからない
            with pytest.raises(APIError) as exc:
                real_supabase_client.rpc(
                    name,
                    {"p_tenant_id": own, "p_forecast_id": forecast["id"], **params},
                ).execute()
            assert exc.value.code == "P0002"
            # 所属しないテナントはロールが無い
            with pytest.raises(APIError) as exc:
                real_supabase_client.rpc(
                    name,
                    {"p_tenant_id": other, "p_forecast_id": forecast["id"], **params},
                ).execute()
            assert exc.value.code == "42501"
        assert _reflected(admin_db, other)[0]["quantity"] == 1

    def test_role_without_permission_cannot_change(
        self, real_supabase_client, admin_db, auth_user_id, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        forecast = self._forecast(
            admin_db, forecast_fixture, "2026-10-01T00:00:00+00:00"
        )
        admin_db.table("organization_members").update({"role": "iso_officer"}).eq(
            "user_id", auth_user_id
        ).eq("tenant_id", own).execute()

        with pytest.raises(APIError) as exc:
            real_supabase_client.rpc(
                "set_forecast_status",
                {
                    "p_tenant_id": own,
                    "p_forecast_id": forecast["id"],
                    "p_status": "canceled",
                },
            ).execute()
        assert exc.value.code == "42501"

    def test_user_cannot_write_directly(
        self, real_supabase_client, admin_db, auth_user_id, forecast_fixture
    ):
        """履歴を残さずに値を変えられないよう、書き込みは RPC だけにする。"""
        own = forecast_fixture["tenants"]["own"]
        forecast = self._forecast(
            admin_db, forecast_fixture, "2026-10-01T00:00:00+00:00"
        )

        updated = _rows(
            real_supabase_client.table("forecasts")
            .update({"quantity": 1})
            .eq("id", forecast["id"])
            .execute()
        )
        assert updated == []
        with pytest.raises(APIError):
            real_supabase_client.table("forecast_events").insert(
                {
                    "tenant_id": own,
                    "forecast_id": forecast["id"],
                    "kind": "manually_updated",
                    "actor_id": auth_user_id,
                }
            ).execute()
        assert _reflected(admin_db, own)[0]["quantity"] == 36000


def _order(
    admin_db, forecast_fixture, deadline: str | None, **overrides: Any
) -> dict[str, Any]:
    """受注を作る（service role。受注のトリガーは誰が書いても動く）。"""
    return _rows(
        admin_db.table("orders")
        .insert(
            {
                "tenant_id": forecast_fixture["tenants"]["own"],
                "customer_id": forecast_fixture["customer_id"],
                "product_id": forecast_fixture["product_id"],
                "quantity": 9000,
                "deadline_date": deadline,
                "status": "draft",
                **overrides,
            }
        )
        .execute()
    )[0]


def _links(admin_db, tenant_id: str) -> list[dict[str, Any]]:
    return _rows(
        admin_db.table("forecast_order_links")
        .select("forecast_id, order_id, method, rule, unlinked_at, unlink_reason")
        .eq("tenant_id", tenant_id)
        .order("id")
        .execute()
    )


def _active(admin_db, tenant_id: str) -> list[tuple[int, int, str]]:
    return [
        (link["forecast_id"], link["order_id"], link["method"])
        for link in _links(admin_db, tenant_id)
        if link["unlinked_at"] is None
    ]


@pytest.mark.integration
class TestForecastOrderLinks:
    """正式な注文を内示に結び付ける（Issue #730）。"""

    def _forecast(
        self, admin_db, forecast_fixture, line: dict[str, Any] = _NEXT_MONTH
    ) -> dict[str, Any]:
        row = forecast_fixture["staging"]()
        _process_line_items(admin_db, row, [line], None, None)
        forecasts = _reflected(admin_db, forecast_fixture["tenants"]["own"])
        return max(forecasts, key=lambda f: f["id"])

    def test_order_from_document_is_linked_to_forecast(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        """取り込み（upsert_order_by_dedupe_key）で作った受注も結び付く。"""
        from app.routers.transaction.forecasts import _get_detail, list_forecasts

        own = forecast_fixture["tenants"]["own"]
        forecast = self._forecast(admin_db, forecast_fixture)
        row = forecast_fixture["staging"]()

        created = _process_line_items(
            admin_db,
            row,
            [
                {
                    **_NEXT_MONTH,
                    "quantity": 12000,
                    "delivery_date": "2026-11-20",
                    "certainty": "confirmed",
                    "forecast_period_start": None,
                    "forecast_period_end": None,
                }
            ],
            None,
            None,
        )

        assert created == 1
        [order] = _rows(
            admin_db.table("orders").select("id").eq("tenant_id", own).execute()
        )
        [link] = _links(admin_db, own)
        assert (link["forecast_id"], link["order_id"], link["method"]) == (
            forecast["id"],
            order["id"],
            "auto",
        )
        assert link["rule"] == "customer_product_period"

        [item] = list_forecasts(tenant_id=own, client=real_supabase_client)
        assert (item["ordered_quantity"], item["order_state"]) == (12000, "partial")
        detail = _get_detail(real_supabase_client, own, forecast["id"])
        assert [(lk["order_id"], lk["method"]) for lk in detail["links"]] == [
            (order["id"], "auto")
        ]
        linked_event = detail["events"][0]
        assert linked_event["kind"] == "linked"
        assert linked_event["after"]["order_id"] == order["id"]
        assert detail["candidate_orders"] == []

    def test_weekly_orders_are_linked_to_monthly_forecast(
        self, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        forecast = self._forecast(admin_db, forecast_fixture)

        orders = [
            _order(admin_db, forecast_fixture, f"2026-11-{day:02d}")
            for day in (7, 14, 21, 28)
        ]
        _order(admin_db, forecast_fixture, "2026-12-01")

        assert _active(admin_db, own) == [
            (forecast["id"], o["id"], "auto") for o in orders
        ]

    def test_ambiguous_forecasts_are_not_linked(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        """11月の内示と11〜12月の内示の両方に当たる受注は結び付けず、候補に出す。"""
        from app.routers.transaction.forecasts import _get_detail

        own = forecast_fixture["tenants"]["own"]
        monthly = self._forecast(admin_db, forecast_fixture)
        self._forecast(
            admin_db,
            forecast_fixture,
            {**_NEXT_MONTH, "forecast_period_end": "2026-12"},
        )

        order = _order(admin_db, forecast_fixture, "2026-11-20")

        assert _links(admin_db, own) == []
        detail = _get_detail(real_supabase_client, own, monthly["id"])
        assert [
            (c["order_id"], c["in_period"]) for c in detail["candidate_orders"]
        ] == [(order["id"], True)]

    def test_existing_order_is_linked_when_forecast_is_created(
        self, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        order = _order(admin_db, forecast_fixture, "2026-11-20")
        assert _links(admin_db, own) == []

        forecast = self._forecast(admin_db, forecast_fixture)

        assert _active(admin_db, own) == [(forecast["id"], order["id"], "auto")]

    def test_order_changed_out_of_period_is_unlinked_and_relinked(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        """ユーザー JWT で受注を直しても判定する（トリガーは SECURITY DEFINER）。"""
        own = forecast_fixture["tenants"]["own"]
        forecast = self._forecast(admin_db, forecast_fixture)
        order = _order(admin_db, forecast_fixture, "2026-11-20")

        real_supabase_client.table("orders").update({"deadline_date": "2026-12-05"}).eq(
            "id", order["id"]
        ).execute()

        assert _active(admin_db, own) == []
        assert _links(admin_db, own)[0]["unlink_reason"] == "order_changed"

        real_supabase_client.table("orders").update({"deadline_date": "2026-11-25"}).eq(
            "id", order["id"]
        ).execute()

        assert _active(admin_db, own) == [(forecast["id"], order["id"], "auto")]
        assert [e["kind"] for e in _events(admin_db, forecast["id"])] == [
            "created_from_document",
            "linked",
            "unlinked",
            "linked",
        ]

    def test_status_changes_keep_link_and_canceled_order_is_not_counted(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        from app.routers.transaction.forecasts import list_forecasts

        own = forecast_fixture["tenants"]["own"]
        forecast = self._forecast(admin_db, forecast_fixture)
        order = _order(admin_db, forecast_fixture, "2026-11-20", quantity=36000)

        for new_status in ("confirmed", "in_progress", "canceled"):
            admin_db.table("orders").update({"status": new_status}).eq(
                "id", order["id"]
            ).execute()

        assert _active(admin_db, own) == [(forecast["id"], order["id"], "auto")]
        [item] = list_forecasts(tenant_id=own, client=real_supabase_client)
        assert (item["ordered_quantity"], item["order_state"]) == (0, "none")

    @pytest.mark.parametrize(
        "overrides",
        [
            {"status": "canceled"},
            {"customer_certainty": "forecast"},
            {"customer_certainty": "forecast_tentative"},
        ],
    )
    def test_orders_not_to_link(self, admin_db, forecast_fixture, overrides):
        own = forecast_fixture["tenants"]["own"]
        self._forecast(admin_db, forecast_fixture)

        _order(admin_db, forecast_fixture, "2026-11-20", **overrides)

        assert _links(admin_db, own) == []

    def test_manual_unlink_is_not_relinked_and_manual_link_is_kept(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        forecast = self._forecast(admin_db, forecast_fixture)
        order = _order(admin_db, forecast_fixture, "2026-11-20")

        real_supabase_client.rpc(
            "unlink_forecast_order",
            {
                "p_tenant_id": own,
                "p_forecast_id": forecast["id"],
                "p_order_id": order["id"],
            },
        ).execute()
        # 受注を直しても、手で外した組み合わせは結び付け直さない
        real_supabase_client.table("orders").update({"deadline_date": "2026-11-21"}).eq(
            "id", order["id"]
        ).execute()

        assert _active(admin_db, own) == []
        assert _links(admin_db, own)[0]["unlink_reason"] == "manual"

        # 手で結び付けた受注は、条件に合わなくなっても外さない
        real_supabase_client.rpc(
            "link_forecast_order",
            {
                "p_tenant_id": own,
                "p_forecast_id": forecast["id"],
                "p_order_id": order["id"],
                "p_method": "manual",
            },
        ).execute()
        real_supabase_client.table("orders").update({"deadline_date": "2027-02-01"}).eq(
            "id", order["id"]
        ).execute()

        assert _active(admin_db, own) == [(forecast["id"], order["id"], "manual")]

    def test_link_to_another_forecast(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        """手での結び付けは別の内示の受注を奪わない。「受注にする」は自動の結び付けを付け替える。"""
        own = forecast_fixture["tenants"]["own"]
        monthly = self._forecast(admin_db, forecast_fixture)
        quarter = self._forecast(admin_db, forecast_fixture, _QUARTER)
        order = _order(admin_db, forecast_fixture, "2026-11-20")
        assert _active(admin_db, own) == [(monthly["id"], order["id"], "auto")]

        params = {
            "p_tenant_id": own,
            "p_forecast_id": quarter["id"],
            "p_order_id": order["id"],
        }
        with pytest.raises(APIError) as exc:
            real_supabase_client.rpc(
                "link_forecast_order", {**params, "p_method": "manual"}
            ).execute()
        assert exc.value.code == "P0001"

        real_supabase_client.rpc(
            "link_forecast_order", {**params, "p_method": "created_from_forecast"}
        ).execute()

        assert _active(admin_db, own) == [
            (quarter["id"], order["id"], "created_from_forecast")
        ]
        assert [
            link["unlink_reason"]
            for link in _links(admin_db, own)
            if link["unlinked_at"]
        ] == ["replaced"]

    def test_repair_order_cannot_be_linked(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        forecast = self._forecast(admin_db, forecast_fixture)
        repair = _order(
            admin_db,
            forecast_fixture,
            "2026-11-20",
            order_type="repair",
            product_id=None,
            quantity=None,
            work_description="修理",
        )

        with pytest.raises(APIError) as exc:
            real_supabase_client.rpc(
                "link_forecast_order",
                {
                    "p_tenant_id": own,
                    "p_forecast_id": forecast["id"],
                    "p_order_id": repair["id"],
                    "p_method": "manual",
                },
            ).execute()
        assert exc.value.code == "22023"

    def test_rls_and_other_tenant(
        self, real_supabase_client, admin_db, auth_user_id, forecast_fixture
    ):
        own = forecast_fixture["tenants"]["own"]
        forecast = self._forecast(admin_db, forecast_fixture)
        order = _order(admin_db, forecast_fixture, "2026-11-20")

        visible = _rows(
            real_supabase_client.table("forecast_order_links")
            .select("order_id")
            .eq("tenant_id", own)
            .execute()
        )
        assert visible == [{"order_id": order["id"]}]

        # 直接は書けない（履歴を残さずに結び付け・外しができないように）
        updated = _rows(
            real_supabase_client.table("forecast_order_links")
            .update({"unlinked_at": "2026-12-01T00:00:00+00:00"})
            .eq("tenant_id", own)
            .execute()
        )
        assert updated == []
        with pytest.raises(APIError):
            real_supabase_client.table("forecast_order_links").insert(
                {
                    "tenant_id": own,
                    "forecast_id": forecast["id"],
                    "order_id": order["id"],
                    "method": "manual",
                }
            ).execute()
        with pytest.raises(APIError):
            real_supabase_client.rpc(
                "forecast_auto_link_order", {"p_order_id": order["id"]}
            ).execute()

        # 別テナントを渡しても、そのテナントのロールが無い
        with pytest.raises(APIError) as exc:
            real_supabase_client.rpc(
                "unlink_forecast_order",
                {
                    "p_tenant_id": forecast_fixture["tenants"]["other"],
                    "p_forecast_id": forecast["id"],
                    "p_order_id": order["id"],
                },
            ).execute()
        assert exc.value.code == "42501"

        admin_db.table("organization_members").update({"role": "iso_officer"}).eq(
            "user_id", auth_user_id
        ).eq("tenant_id", own).execute()
        with pytest.raises(APIError) as exc:
            real_supabase_client.rpc(
                "unlink_forecast_order",
                {
                    "p_tenant_id": own,
                    "p_forecast_id": forecast["id"],
                    "p_order_id": order["id"],
                },
            ).execute()
        assert exc.value.code == "42501"
        assert _active(admin_db, own) == [(forecast["id"], order["id"], "auto")]


@pytest.mark.integration
class TestProductForecastMarks:
    """日報の実績に並べる、まだ受注になっていない内示（Issue #732）。"""

    def test_marks_follow_linked_orders(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        from datetime import date

        from app.services.forecast_mark_service import load_product_forecast_marks

        own = forecast_fixture["tenants"]["own"]
        product_id = forecast_fixture["product_id"]
        row = forecast_fixture["staging"]()
        _process_line_items(admin_db, row, [_NEXT_MONTH], None, None)
        [forecast] = _reflected(admin_db, own)
        # 2026年11月の内示を、11月の時点で見る
        today = date(2026, 11, 2)

        marks = load_product_forecast_marks(real_supabase_client, own, today)
        assert [
            (m["forecast_id"], m["customer_name"], m["quantity"], m["order_state"])
            for m in marks[product_id]
        ] == [
            (forecast["id"], "integration forecast customer", 36000, "none"),
        ]

        # 正式な注文が結び付くと一部受注、内示の数量に届くと出さない
        _order(admin_db, forecast_fixture, "2026-11-20", status="confirmed")
        [mark] = load_product_forecast_marks(real_supabase_client, own, today)[
            product_id
        ]
        assert (mark["ordered_quantity"], mark["order_state"]) == (9000, "partial")

        _order(
            admin_db,
            forecast_fixture,
            "2026-11-27",
            status="confirmed",
            quantity=27000,
        )
        assert load_product_forecast_marks(real_supabase_client, own, today) == {}

        # 受注を取り消すと未受注に戻る
        admin_db.table("orders").update({"status": "canceled"}).eq(
            "tenant_id", own
        ).execute()
        assert product_id in load_product_forecast_marks(
            real_supabase_client, own, today
        )
        # 期間が過ぎた内示は出さない
        assert (
            load_product_forecast_marks(real_supabase_client, own, date(2026, 12, 4))
            == {}
        )

    def test_other_tenant_forecasts_are_not_visible(
        self, real_supabase_client, admin_db, forecast_fixture
    ):
        """ユーザー JWT で読むので、所属していないテナントの内示は RLS で見えない。"""
        from datetime import date

        from app.services.forecast_mark_service import load_product_forecast_marks

        other = forecast_fixture["tenants"]["other"]
        row = forecast_fixture["staging"]("other")
        _replace(
            admin_db,
            other,
            row["id"],
            [
                {
                    "line_index": 0,
                    "product_id": forecast_fixture["product_id"],
                    "period_start": "2026-11-01",
                    "period_end": "2026-11-01",
                    "quantity": 1,
                    "certainty": "forecast",
                }
            ],
        )

        assert (
            load_product_forecast_marks(real_supabase_client, other, date(2026, 11, 2))
            == {}
        )
