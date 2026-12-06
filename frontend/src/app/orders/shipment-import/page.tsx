import { LegacyShipmentRedirect } from "@/components/orders/shipping/legacy-redirect"
import { SHIPMENT_IMPORT_HREF } from "@/lib/shipment-utils"

/** 旧「弥生の取り込み」。送品の消し込みのハブの配下へ移した（Issue #737） */
export default function LegacyShipmentImportPage() {
  return <LegacyShipmentRedirect to={SHIPMENT_IMPORT_HREF} />
}
