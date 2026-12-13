// Package calendar は工場の稼働カレンダー計算を提供する。
//
// backend/app/utils/calendar.py の移植。挙動は Python 実装に合わせる
// （開始が休憩中のときの残り稼働時間など、仕様か不具合か判別できない挙動も含めて再現する）。
// 稼働時間（9:00-17:00）と昼休憩（12:00-13:00）は JST 基準。
package calendar

import (
	"fmt"
	"math"
	"time"

	// コンテナ（distroless / scratch）には tzdata が無いため、実行ファイルに埋め込む。
	_ "time/tzdata"
)

// JST は業務の暦日・時刻を判定するタイムゾーン。
var JST = mustLoadJST()

func mustLoadJST() *time.Location {
	loc, err := time.LoadLocation("Asia/Tokyo")
	if err != nil {
		panic(err)
	}
	return loc
}

const (
	WorkStartHour       = 9
	WorkEndHour         = 17
	BreakStartHour      = 12
	BreakEndHour        = 13
	BreakDurationMinute = 60

	// epsilon は浮動小数点誤差を吸収する閾値（0.01分 = 0.6秒）。
	epsilon = 0.01
)

// Segment は (開始, 終了) の組。Python の tuple[datetime, datetime] に当たる。
type Segment struct {
	Start time.Time
	End   time.Time
}

// Config は稼働カレンダーの設定。Python の CalendarConfig に当たる。
// 日付は "2006-01-02"（JST の暦日）をキーにする。
type Config struct {
	Holidays map[string]bool
	Workdays map[string]bool
}

// NewConfig は日付文字列（"2006-01-02"）のスライスから Config を作る。
func NewConfig(holidays, workdays []string) *Config {
	c := &Config{Holidays: map[string]bool{}, Workdays: map[string]bool{}}
	for _, d := range holidays {
		c.Holidays[d] = true
	}
	for _, d := range workdays {
		c.Workdays[d] = true
	}
	return c
}

// IsHoliday は dt が休日かどうかを返す。
// 優先順位は 稼働日の上書き → 休日 → 土日（Python と同じ）。
func (c *Config) IsHoliday(dt time.Time) bool {
	dt = toBusinessTZ(dt)
	key := dt.Format("2006-01-02")
	if c.Workdays[key] {
		return false
	}
	if c.Holidays[key] {
		return true
	}
	wd := dt.Weekday()
	return wd == time.Saturday || wd == time.Sunday
}

// defaultConfig は DB の情報が無いときに使う（土日が休み）。
var defaultConfig = NewConfig(nil, nil)

func resolve(c *Config) *Config {
	if c == nil {
		return defaultConfig
	}
	return c
}

func toBusinessTZ(dt time.Time) time.Time { return dt.In(JST) }

// timeOfDay は 0:00 からの経過時間。Python の dt.time() 比較に使う。
func timeOfDay(dt time.Time) time.Duration {
	return time.Duration(dt.Hour())*time.Hour +
		time.Duration(dt.Minute())*time.Minute +
		time.Duration(dt.Second())*time.Second +
		time.Duration(dt.Nanosecond())
}

// at は dt と同じ日の h:m:00 を返す（Python の replace(hour=, minute=, second=0, microsecond=0)）。
func at(dt time.Time, h, m int) time.Time {
	return time.Date(dt.Year(), dt.Month(), dt.Day(), h, m, 0, 0, dt.Location())
}

// minutes は分（小数）を Duration にする。Python の timedelta(minutes=x) と同じく
// マイクロ秒に丸める。
func minutes(m float64) time.Duration {
	us := math.RoundToEven(m * 60e6)
	return time.Duration(us) * time.Microsecond
}

// totalSeconds は Python の timedelta.total_seconds() と同じ計算（マイクロ秒を 1e6 で割る）。
func totalSeconds(d time.Duration) float64 {
	return float64(d/time.Microsecond) / 1e6
}

func isOutsideWorkHours(dt time.Time) bool {
	tod := timeOfDay(dt)
	return tod < WorkStartHour*time.Hour || tod >= WorkEndHour*time.Hour
}

// IsDuringBreak は dt が休憩時間（12:00 以上 13:00 未満）かどうかを返す。
func IsDuringBreak(dt time.Time) bool {
	tod := timeOfDay(toBusinessTZ(dt))
	return BreakStartHour*time.Hour <= tod && tod < BreakEndHour*time.Hour
}

// AdjustStartTimeForBreak は休憩中なら 13:00 に調整する。
func AdjustStartTimeForBreak(dt time.Time) time.Time {
	dt = toBusinessTZ(dt)
	if IsDuringBreak(dt) {
		return at(dt, BreakEndHour, 0)
	}
	return dt
}

// IsWorkday は dt が稼働日かどうかを返す。cfg が nil ならデフォルト（土日休み）。
func IsWorkday(dt time.Time, cfg *Config) bool {
	return !resolve(cfg).IsHoliday(dt)
}

// GetNextWorkStart は dt 以降の次の稼働開始日時（9:00）を返す。
func GetNextWorkStart(dt time.Time, cfg *Config) time.Time {
	dt = toBusinessTZ(dt)
	if IsWorkday(dt, cfg) && timeOfDay(dt) < WorkStartHour*time.Hour {
		return at(dt, WorkStartHour, 0)
	}
	next := at(dt.AddDate(0, 0, 1), WorkStartHour, 0)
	for !IsWorkday(next, cfg) {
		next = next.AddDate(0, 0, 1)
	}
	return next
}

// GetNextAvailableStartTime は開始可能な日時を返す。休憩中なら 13:00 に調整する。
// durationMinutes は Python 版でも使われない（後方互換のための引数）。
func GetNextAvailableStartTime(current time.Time, _ float64, cfg *Config) time.Time {
	current = toBusinessTZ(current)
	var start time.Time
	switch {
	case !IsWorkday(current, cfg) || timeOfDay(current) >= WorkEndHour*time.Hour:
		start = GetNextWorkStart(current, cfg)
	case timeOfDay(current) < WorkStartHour*time.Hour:
		start = at(current, WorkStartHour, 0)
	default:
		start = current
	}
	return AdjustStartTimeForBreak(start)
}

// validateStart は開始が稼働日かつ稼働時間内であることを確かめる。
func validateStart(start time.Time, cfg *Config) error {
	if !IsWorkday(start, cfg) {
		return fmt.Errorf("開始日時が稼働日ではありません: %s", start)
	}
	if isOutsideWorkHours(start) {
		return fmt.Errorf("開始時刻が稼働時間（%d:00 - %d:00）外です: %s",
			WorkStartHour, WorkEndHour, start.Format("15:04:05"))
	}
	return nil
}

// CalculateEndTime は開始日時と所要時間から終了日時を求める。
// 休憩をまたぐ場合は終了に休憩分を足す。17:00 を超えるとエラー。
func CalculateEndTime(start time.Time, durationMinutes float64, cfg *Config) (time.Time, error) {
	start = toBusinessTZ(start)
	if err := validateStart(start, cfg); err != nil {
		return time.Time{}, err
	}
	end := start.Add(minutes(durationMinutes))
	breakStart := at(start, BreakStartHour, 0)
	if start.Before(breakStart) && end.After(breakStart) {
		end = end.Add(minutes(BreakDurationMinute))
	}
	limit := at(start, WorkEndHour, 0)
	if end.After(limit) {
		return time.Time{}, fmt.Errorf("作業が稼働時間を超えます。開始: %s, 所要時間: %v分, 終了予定: %s, 稼働終了: %s",
			start, durationMinutes, end, limit)
	}
	return end, nil
}

// CalculateRemainingWorkMinutes は start からその日の 17:00 までの残り稼働分を返す。
//
// 注意: start が休憩中（12:00-13:00）のとき、Python 版は休憩分を引かない
// （start < 12:00 のときだけ引く）。挙動を合わせるためそのまま再現している。
func CalculateRemainingWorkMinutes(start time.Time, cfg *Config) (float64, error) {
	start = toBusinessTZ(start)
	if err := validateStart(start, cfg); err != nil {
		return 0, err
	}
	limit := at(start, WorkEndHour, 0)
	remaining := totalSeconds(limit.Sub(start)) / 60
	if start.Before(at(start, BreakStartHour, 0)) {
		remaining -= BreakDurationMinute
	}
	return remaining, nil
}

// SplitWorkAcrossDays は所要時間を複数の営業日に分割する。
func SplitWorkAcrossDays(start time.Time, durationMinutes float64, cfg *Config) ([]Segment, error) {
	if durationMinutes <= 0 {
		return nil, fmt.Errorf("所要時間は正の値である必要があります: %v分", durationMinutes)
	}
	start = toBusinessTZ(start)
	if err := validateStart(start, cfg); err != nil {
		return nil, err
	}

	var schedules []Segment
	remaining := durationMinutes
	current := start

	for remaining > epsilon {
		remainingToday, err := CalculateRemainingWorkMinutes(current, cfg)
		if err != nil {
			return nil, err
		}
		if remaining <= remainingToday+epsilon {
			end := current.Add(minutes(remaining))
			breakStart := at(current, BreakStartHour, 0)
			if current.Before(breakStart) && end.After(breakStart) {
				end = end.Add(minutes(BreakDurationMinute))
			}
			schedules = append(schedules, Segment{current, end})
			remaining = 0
		} else {
			endOfDay := at(current, WorkEndHour, 0)
			schedules = append(schedules, Segment{current, endOfDay})
			remaining -= remainingToday
			current = GetNextWorkStart(endOfDay, cfg)
		}
	}
	return schedules, nil
}

// breakAdjustedSlotMinutes は current から windowEnd までの実稼働分（昼休憩を除く）。
func breakAdjustedSlotMinutes(current, windowEnd time.Time) float64 {
	slot := totalSeconds(windowEnd.Sub(current)) / 60
	breakStart := at(current, BreakStartHour, 0)
	breakEnd := at(current, BreakEndHour, 0)
	if current.Before(breakEnd) && windowEnd.After(breakStart) {
		overlapStart := maxTime(current, breakStart)
		overlapEnd := minTime(windowEnd, breakEnd)
		if overlapEnd.After(overlapStart) {
			slot -= totalSeconds(overlapEnd.Sub(overlapStart)) / 60
		}
	}
	return slot
}

// SplitWorkInWindow は windowEnd までの稼働時間に durationMinutes を greedy に詰める。
// 戻り値は (詰め込めた区間, 収まらなかった残り分)。
func SplitWorkInWindow(start, windowEnd time.Time, durationMinutes float64, cfg *Config) ([]Segment, float64) {
	if durationMinutes <= 0 {
		return nil, 0
	}
	current := toBusinessTZ(start)
	windowEnd = toBusinessTZ(windowEnd)
	var segments []Segment
	remaining := durationMinutes

	for remaining > epsilon {
		if !current.Before(windowEnd) {
			break
		}
		if !IsWorkday(current, cfg) || isOutsideWorkHours(current) {
			current = GetNextWorkStart(current, cfg)
			continue
		}

		endOfDay := at(current, WorkEndHour, 0)
		effectiveEnd := minTime(windowEnd, endOfDay)
		slot := breakAdjustedSlotMinutes(current, effectiveEnd)

		if slot < epsilon {
			if !effectiveEnd.Before(endOfDay) {
				current = GetNextWorkStart(endOfDay, cfg)
				continue
			}
			break
		}

		breakStart := at(current, BreakStartHour, 0)
		if remaining <= slot+epsilon {
			end := current.Add(minutes(remaining))
			if current.Before(breakStart) && current.Add(minutes(remaining)).After(breakStart) {
				end = end.Add(minutes(BreakDurationMinute))
			}
			end = minTime(end, effectiveEnd)
			segments = append(segments, Segment{current, end})
			remaining = 0
		} else {
			segments = append(segments, Segment{current, effectiveEnd})
			remaining -= slot
			if !effectiveEnd.Before(endOfDay) {
				current = GetNextWorkStart(endOfDay, cfg)
			} else {
				break
			}
		}
	}
	return segments, remaining
}

// CountWorkingMinutes は start〜end のうち稼働時間（稼働日の 9:00-17:00、昼休憩を除く）の分数。
func CountWorkingMinutes(start, end time.Time, cfg *Config) float64 {
	start = toBusinessTZ(start)
	end = toBusinessTZ(end)
	total := 0.0
	day := at(start, 0, 0)
	lastDay := at(end, 0, 0)
	for !day.After(lastDay) {
		workStart := at(day, WorkStartHour, 0)
		if IsWorkday(workStart, cfg) {
			workEnd := at(day, WorkEndHour, 0)
			slotStart := maxTime(start, workStart)
			slotEnd := minTime(end, workEnd)
			if slotEnd.After(slotStart) {
				total += breakAdjustedSlotMinutes(slotStart, slotEnd)
			}
		}
		day = day.AddDate(0, 0, 1)
	}
	return total
}

// AddWorkingDays は dt から稼働日を days 日（負なら前へ）数えた日の同じ時刻を返す。
func AddWorkingDays(dt time.Time, days int, cfg *Config) time.Time {
	dt = toBusinessTZ(dt)
	step := 1
	if days <= 0 {
		step = -1
	}
	remaining := days
	if remaining < 0 {
		remaining = -remaining
	}
	for remaining > 0 {
		dt = dt.AddDate(0, 0, step)
		if IsWorkday(dt, cfg) {
			remaining--
		}
	}
	return dt
}

func minTime(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

func maxTime(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}
