import { ShipmentNameMatching } from "@/components/shipment-names/shipment-name-matching"

/** 弥生の名寄せ（Issue #667）。URL: /orders/shipping/names（#737 で送品の消し込みのハブの配下へ移した） */
export default function ShipmentNamesPage() {
  return <ShipmentNameMatching />
}
