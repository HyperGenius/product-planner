# backend/app/routers/master/__init__.py
from .calendars import calendar_router
from .customer_contacts import customer_contact_router
from .customer_extraction_prompt import customer_extraction_prompt_router
from .customer_trade_flows import customer_trade_flow_router
from .customers import customer_router
from .equipment_groups import equipment_group_router
from .equipments import equipment_router
from .process_routings import process_routing_router
from .product_lead_times import product_lead_time_router
from .products import product_router
from .scheduling_settings import scheduling_settings_router
from .untracked_process_names import untracked_process_name_router

__all__ = [
    "product_router",
    "product_lead_time_router",
    "equipment_router",
    "equipment_group_router",
    "process_routing_router",
    "calendar_router",
    "customer_router",
    "customer_contact_router",
    "customer_trade_flow_router",
    "customer_extraction_prompt_router",
    "scheduling_settings_router",
    "untracked_process_name_router",
]
