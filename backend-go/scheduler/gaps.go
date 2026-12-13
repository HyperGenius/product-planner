// Package scheduler は backend/app/scheduler_logic.py のうち、DB に触れない計算部分の移植。
package scheduler

import (
	"encoding/json"
	"time"

	"github.com/HyperGenius/product-planner/backend-go/calendar"
)

// Params は SchedulingParams のうちギャップ詰め込みで使うもの。
type Params struct {
	GuardTimeMinutes int `json:"guard_time_minutes"`
	MinSlotMinutes   int `json:"min_slot_minutes"`
	MaxFragments     int `json:"max_fragments"`
}

// DefaultParams は Python の SchedulingParams の既定値（ガードタイム 0・最低スロット 0・最大断片数 10）。
func DefaultParams() Params { return Params{MaxFragments: 10} }

// UnmarshalJSON は省略されたフィールドに既定値を入れる（スキーマの default と同じ）。
func (p *Params) UnmarshalJSON(b []byte) error {
	type plain Params
	v := plain(DefaultParams())
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	*p = Params(v)
	return nil
}

// Interval は (開始, 終了) の時刻の組。既存スケジュールと、返す区間に使う。
type Interval struct {
	Start time.Time `json:"start"`
	End   time.Time `json:"end"`
}

// Existing は設備に既に入っているスケジュール（開始時刻の昇順で渡す）。
type Existing = Interval

// BuildGaps は既存スケジュールとガードタイムから使用可能なギャップを作る。
// existing が空のときは nil を返す（Python 版は呼び出し側で空を弾いているため到達しない）。
func BuildGaps(currentProcessStart time.Time, existing []Existing, guardMinutes int) []calendar.Segment {
	if len(existing) == 0 {
		return nil
	}
	guard := time.Duration(guardMinutes) * time.Minute
	var gaps []calendar.Segment

	gapEnd := existing[0].Start.Add(-guard)
	if gapEnd.After(currentProcessStart) {
		gaps = append(gaps, calendar.Segment{Start: currentProcessStart, End: gapEnd})
	}
	for i := 0; i < len(existing)-1; i++ {
		prevEnd := existing[i].End.Add(guard)
		nextStart := existing[i+1].Start.Add(-guard)
		if nextStart.After(prevEnd) {
			gaps = append(gaps, calendar.Segment{Start: prevEnd, End: nextStart})
		}
	}
	return gaps
}

// GreedyFillGaps はギャップに所要時間を greedy に詰める。
// 断片数の超過、または全量を収容できない場合は ok=false。
func GreedyFillGaps(gaps []calendar.Segment, totalDurationMin float64, params Params, cfg *calendar.Config) (segments []calendar.Segment, ok bool) {
	var all []calendar.Segment
	remaining := totalDurationMin

	for _, gap := range gaps {
		if remaining <= 0 {
			break
		}
		actualStart := calendar.GetNextAvailableStartTime(gap.Start, 0, cfg)
		if !actualStart.Before(gap.End) {
			continue
		}
		roughMinutes := gap.End.Sub(actualStart).Seconds() / 60
		if roughMinutes < float64(params.MinSlotMinutes) {
			continue
		}
		var segs []calendar.Segment
		segs, remaining = calendar.SplitWorkInWindow(actualStart, gap.End, remaining, cfg)
		all = append(all, segs...)
		if len(all) > params.MaxFragments {
			return nil, false
		}
	}

	if remaining > 0.01 || len(all) == 0 {
		return nil, false
	}
	return all, true
}
