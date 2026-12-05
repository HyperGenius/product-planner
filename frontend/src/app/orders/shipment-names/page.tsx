import { LegacyShipmentRedirect } from "@/components/orders/shipping/legacy-redirect"
import { SHIPMENT_NAMES_HREF } from "@/lib/shipment-utils"

/** 旧「弥生の名寄せ」。送品の消し込みのハブの配下へ移した（Issue #737） */
export default function LegacyShipmentNamesPage() {
  return <LegacyShipmentRedirect to={SHIPMENT_NAMES_HREF} />
}
