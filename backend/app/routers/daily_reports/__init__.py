# backend/app/routers/daily_reports/__init__.py
from .inspection_lots import daily_report_inspection_lot_router
from .name_matching import daily_report_names_router
from .product_processes import daily_report_product_process_router
from .progress import daily_report_progress_router
from .stock import daily_report_stock_router
from .stock_assignments import daily_report_stock_assignment_router
from .unordered_assignments import daily_report_unordered_assignment_router
from .unordered_reviews import daily_report_unordered_review_router

__all__ = [
    "daily_report_inspection_lot_router",
    "daily_report_names_router",
    "daily_report_product_process_router",
    "daily_report_progress_router",
    "daily_report_stock_router",
    "daily_report_stock_assignment_router",
    "daily_report_unordered_assignment_router",
    "daily_report_unordered_review_router",
]
