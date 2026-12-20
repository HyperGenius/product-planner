import { differenceInCalendarDays, format, parseISO } from "date-fns"
import type { OrderSimulateResponse } from "@/types/order"

/**
 * シミュレーション結果が希望納期を過ぎるときの、どの工程から・何日超過するか（Issue #801）。
 * 工程の終了日（暦日）と希望納期の日付を比べるだけで、遅れの原因までは推定しない
 */
export interface SimulationOverrun {
  /** 回答納期が希望納期を過ぎる日数（最終工程の終了日 − 希望納期。1以上） */
  overDays: number
  /** 終了日が希望納期より後の工程の位置（工程スケジュールの添字） */
  overIndexes: number[]
  /** 希望納期を過ぎる最初の工程の位置と名前 */
  first: { index: number; processName: string }
}

/** 希望納期（"YYYY-MM-DD"）を過ぎる工程が無ければ null（希望納期が無い・結果が無いときも null） */
export function simulationOverrun(
  result: Pick<OrderSimulateResponse, "process_schedules"> | null | undefined,
  desiredDeadline: string | null | undefined,
): SimulationOverrun | null {
  if (!result || !desiredDeadline) return null
  const deadline = parseISO(desiredDeadline.slice(0, 10))
  if (Number.isNaN(deadline.getTime())) return null
  const overIndexes: number[] = []
  let lastOverDays = 0
  const schedules = result.process_schedules ?? []
  schedules.forEach((schedule, index) => {
    const end = new Date(schedule.end_time)
    if (Number.isNaN(end.getTime())) return
    const days = differenceInCalendarDays(parseISO(format(end, "yyyy-MM-dd")), deadline)
    if (days > 0) {
      overIndexes.push(index)
      lastOverDays = Math.max(lastOverDays, days)
    }
  })
  if (overIndexes.length === 0) return null
  const index = overIndexes[0]
  return {
    overDays: lastOverDays,
    overIndexes,
    first: { index, processName: schedules[index].process_name },
  }
}
