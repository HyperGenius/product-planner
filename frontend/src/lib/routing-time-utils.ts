/**
 * 工程の段取り時間・単位時間（秒）を表で読みやすい単位に直す（Issue #717）。
 * 例: 0 → "－"、4 → "4秒"、2.5 → "2.5秒"、90 → "1分30秒"、1800 → "30分"、5400 → "1時間30分"
 *
 * 入力・保存は秒のまま（`process_routings.unit_time_seconds` は小数を持つ）。表示だけを直す
 */
export function formatRoutingSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "－"

  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  // 単位時間は小数4桁まで持つので、秒の端数は丸めずに残す（浮動小数の誤差だけ落とす）
  const rest = Number((seconds - hours * 3600 - minutes * 60).toFixed(4))

  const parts: string[] = []
  if (hours > 0) parts.push(`${hours}時間`)
  if (minutes > 0) parts.push(`${minutes}分`)
  if (rest > 0) parts.push(`${rest}秒`)
  return parts.join("")
}
