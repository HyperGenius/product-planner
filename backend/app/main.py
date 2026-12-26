# backend/main.py
import os

from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.routers.admin import admin_router
from app.routers.agent import (
    daily_reports_router,
    heartbeat_router,
    shipment_files_agent_router,
)
from app.routers.auth import device_router
from app.routers.cron import (
    advance_order_status_router,
    compute_daily_report_progress_router,
    cron_router,
    notify_email_intake_slack_router,
    parse_daily_reports_router,
    parse_order_pdfs_router,
    parse_shipment_files_router,
)
from app.routers.daily_reports import (
    daily_report_inspection_lot_router,
    daily_report_names_router,
    daily_report_product_process_router,
    daily_report_progress_router,
    daily_report_stock_assignment_router,
    daily_report_stock_router,
    daily_report_unordered_assignment_router,
    daily_report_unordered_review_router,
)
from app.routers.master import (
    calendar_router,
    customer_contact_router,
    customer_extraction_prompt_router,
    customer_router,
    customer_trade_flow_router,
    equipment_group_router,
    equipment_router,
    process_routing_router,
    product_lead_time_router,
    product_router,
    scheduling_settings_router,
    untracked_process_name_router,
)
from app.routers.tenant import internal_sender_router, member_router
from app.routers.transaction import (
    forecasts_router,
    orders_router,
    production_schedules_router,
    shipment_files_router,
    shipments_router,
)

# .envファイルの読み込み
load_dotenv()

# FastAPIアプリの初期化
app = FastAPI(
    title="Product Planner API",
    description="API on Render",
    version="1.0.0",
    redirect_slashes=False,
)

# CORS設定
_extra_origins = os.getenv("CORS_ALLOWED_ORIGINS", "")
origins = [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
] + [o.strip() for o in _extra_origins.split(",") if o.strip()]

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ルーターの登録
# /products/{product_id} より先に /products/lead-times を登録する
app.include_router(product_lead_time_router)
app.include_router(product_router)
app.include_router(equipment_router)
app.include_router(equipment_group_router)
app.include_router(process_routing_router)
app.include_router(untracked_process_name_router)
app.include_router(calendar_router)
app.include_router(customer_router)
app.include_router(customer_contact_router)
app.include_router(customer_trade_flow_router)
app.include_router(customer_extraction_prompt_router)
app.include_router(daily_report_inspection_lot_router)
app.include_router(daily_report_names_router)
app.include_router(daily_report_product_process_router)
app.include_router(daily_report_progress_router)
app.include_router(daily_report_stock_router)
app.include_router(daily_report_stock_assignment_router)
app.include_router(daily_report_unordered_assignment_router)
app.include_router(daily_report_unordered_review_router)
app.include_router(orders_router)
app.include_router(production_schedules_router)
app.include_router(scheduling_settings_router)
app.include_router(member_router)
app.include_router(internal_sender_router)
app.include_router(device_router)
app.include_router(admin_router)
app.include_router(cron_router)
app.include_router(parse_order_pdfs_router)
app.include_router(notify_email_intake_slack_router)
app.include_router(advance_order_status_router)
app.include_router(parse_daily_reports_router)
app.include_router(compute_daily_report_progress_router)
app.include_router(parse_shipment_files_router)
app.include_router(heartbeat_router)
app.include_router(daily_reports_router)
app.include_router(shipment_files_agent_router)
app.include_router(shipment_files_router)
app.include_router(shipments_router)
app.include_router(forecasts_router)


@app.get("/health")
async def health():
    return {"status": "ok", "platform": "Render"}
