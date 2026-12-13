package scheduler

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"time"
	"unicode/utf8"

	"github.com/HyperGenius/product-planner/backend-go/calendar"
)

// PlaceProcess は backend/app/scheduler_logic.py の _resolve_placement / _select_best_machine /
// _try_gap_fill のうち、DB（リポジトリ）に触れない判断の移植（Issue #765）。
// 入出力は docs/features/go-compute-service/ の JSON スキーマに従う。
//
// 既存スケジュール・パラメータ・最後の終了時刻は、呼び出し側（Python）が読んで事実として渡す。
// 期間（process_start から 90 日）での絞り込みも呼び出し側が行い、ここでは絞り直さない。

// 診断用の placement。
const (
	PlacementGapFill     = "gap_fill"     // 既存スケジュールのギャップに詰めた
	PlacementAppend      = "append"       // 末尾（last_end または process_start の後ろ）に置いた
	PlacementNoEquipment = "no_equipment" // 設備なし
)

// リクエストの大きさの上限（スキーマの maxItems と同じ）。
const (
	MaxCandidates = 100
	MaxExisting   = 10000
	// MaxRequestIDLength は request_id の長さ（文字数）の上限。
	MaxRequestIDLength = 64
)

// CalendarJSON は稼働カレンダーの上書き。日付は JST の暦日（YYYY-MM-DD）。
type CalendarJSON struct {
	Holidays []string `json:"holidays"`
	Workdays []string `json:"workdays"`
}

// Candidate は候補設備と、その設備について Python が読んだ事実。
type Candidate struct {
	MachineID int64 `json:"machine_id"`
	// Params が nil のときは既定値（DefaultParams）。
	Params *Params `json:"params,omitempty"`
	// Existing は start の昇順。process_start から 90 日と重なる分に絞って渡す。
	Existing []Existing `json:"existing"`
	// LastEnd はこの設備の全スケジュールのうち最後の終了時刻（期間で絞らない）。無ければ nil。
	LastEnd *time.Time `json:"last_end"`
}

// PlaceRequest は PlaceProcess の入力（place-process.request.schema.json）。
type PlaceRequest struct {
	RequestID string `json:"request_id,omitempty"`
	// ProcessStart は工程の開始基準時刻（Python の current_process_start）。
	ProcessStart time.Time `json:"process_start"`
	// DurationMinutes は Python が求めた合計所要時間（分）。Go で割り直さない。
	DurationMinutes float64 `json:"duration_minutes"`
	// Standalone が true のとき、候補の Existing / LastEnd / Params を無視する。
	Standalone bool          `json:"standalone,omitempty"`
	Calendar   *CalendarJSON `json:"calendar,omitempty"`
	// Candidates の並び順に意味がある（完了時刻が同じなら先の設備）。空は設備なし。
	Candidates []Candidate `json:"candidates"`
}

// CandidateResult は候補ごとの結果（診断用）。
type CandidateResult struct {
	MachineID  int64     `json:"machine_id"`
	Placement  string    `json:"placement"`
	Start      time.Time `json:"start"`
	Completion time.Time `json:"completion"`
}

// PlaceResponse は PlaceProcess の出力（place-process.response.schema.json）。
type PlaceResponse struct {
	// MachineID は設備なしのとき nil。
	MachineID  *int64            `json:"machine_id"`
	Placement  string            `json:"placement"`
	Start      time.Time         `json:"start"`
	Completion time.Time         `json:"completion"`
	Segments   []Interval        `json:"segments"`
	Candidates []CandidateResult `json:"candidates"`
}

// RequestError は入力の不備（HTTP では 400 invalid_request）。
type RequestError struct {
	Field   string
	Message string
}

func (e *RequestError) Error() string {
	if e.Field == "" {
		return e.Message
	}
	return e.Field + ": " + e.Message
}

// CalculationError はカレンダー計算の失敗（HTTP では 422 calculation_failed。Python の ValueError に当たる）。
type CalculationError struct{ Err error }

func (e *CalculationError) Error() string { return e.Err.Error() }
func (e *CalculationError) Unwrap() error { return e.Err }

var datePattern = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)

func invalid(field, format string, args ...any) error {
	return &RequestError{Field: field, Message: fmt.Sprintf(format, args...)}
}

// Validate はスキーマで表せない検証を行う（Validate で通れば PlaceProcess は入力の不備では失敗しない）。
//   - duration_minutes が有限で正
//   - candidates の数と machine_id の重複
//   - params の範囲
//   - existing が start の昇順で、各要素が start < end
//   - calendar の日付の形式
func Validate(req PlaceRequest) error {
	if math.IsNaN(req.DurationMinutes) || math.IsInf(req.DurationMinutes, 0) || req.DurationMinutes <= 0 {
		return invalid("duration_minutes", "有限の正の数である必要があります: %v", req.DurationMinutes)
	}
	if req.ProcessStart.IsZero() {
		return invalid("process_start", "必須です")
	}
	if n := utf8.RuneCountInString(req.RequestID); n > MaxRequestIDLength {
		return invalid("request_id", "%d 文字までです: %d", MaxRequestIDLength, n)
	}
	if len(req.Candidates) > MaxCandidates {
		return invalid("candidates", "候補は %d 件までです: %d", MaxCandidates, len(req.Candidates))
	}
	if c := req.Calendar; c != nil {
		for i, d := range c.Holidays {
			if !validDate(d) {
				return invalid(fmt.Sprintf("calendar.holidays[%d]", i), "YYYY-MM-DD の暦日である必要があります")
			}
		}
		for i, d := range c.Workdays {
			if !validDate(d) {
				return invalid(fmt.Sprintf("calendar.workdays[%d]", i), "YYYY-MM-DD の暦日である必要があります")
			}
		}
	}

	seen := make(map[int64]bool, len(req.Candidates))
	for i, c := range req.Candidates {
		field := fmt.Sprintf("candidates[%d]", i)
		if seen[c.MachineID] {
			return invalid(field+".machine_id", "候補の中で重複しています: %d", c.MachineID)
		}
		seen[c.MachineID] = true

		if p := c.Params; p != nil {
			if p.GuardTimeMinutes < 0 || p.MinSlotMinutes < 0 || p.MaxFragments < 1 {
				return invalid(field+".params", "guard_time_minutes と min_slot_minutes は 0 以上、max_fragments は 1 以上です")
			}
		}
		if len(c.Existing) > MaxExisting {
			return invalid(field+".existing", "既存スケジュールは %d 件までです: %d", MaxExisting, len(c.Existing))
		}
		for j, e := range c.Existing {
			ef := fmt.Sprintf("%s.existing[%d]", field, j)
			if !e.Start.Before(e.End) {
				return invalid(ef, "start は end より前である必要があります")
			}
			if j > 0 && e.Start.Before(c.Existing[j-1].Start) {
				return invalid(ef+".start", "start の昇順である必要があります")
			}
		}
	}
	return nil
}

func validDate(s string) bool {
	if !datePattern.MatchString(s) {
		return false
	}
	_, err := time.Parse("2006-01-02", s)
	return err == nil
}

// PlaceProcess は 1 工程を、候補設備の既存スケジュールを見て、どの設備のどの区間に置くか決める。
// 入力の不備は *RequestError、カレンダー計算の失敗は *CalculationError で返す。
func PlaceProcess(req PlaceRequest) (PlaceResponse, error) {
	if err := Validate(req); err != nil {
		return PlaceResponse{}, err
	}
	var cfg *calendar.Config
	if req.Calendar != nil {
		cfg = calendar.NewConfig(req.Calendar.Holidays, req.Calendar.Workdays)
	}

	// 設備なし（設備グループ未指定・メンバー未登録）
	if len(req.Candidates) == 0 {
		start := calendar.GetNextAvailableStartTime(req.ProcessStart, req.DurationMinutes, cfg)
		segs, err := calendar.SplitWorkAcrossDays(start, req.DurationMinutes, cfg)
		if err != nil {
			return PlaceResponse{}, &CalculationError{Err: err}
		}
		return PlaceResponse{
			Placement:  PlacementNoEquipment,
			Start:      segs[0].Start.In(calendar.JST),
			Completion: segs[len(segs)-1].End.In(calendar.JST),
			Segments:   toIntervals(segs),
			Candidates: []CandidateResult{},
		}, nil
	}

	var (
		best     *placed
		bestCand Candidate
		results  = make([]CandidateResult, 0, len(req.Candidates))
	)
	for _, c := range req.Candidates {
		p, err := placeOnMachine(req, c, cfg)
		if err != nil {
			return PlaceResponse{}, &CalculationError{Err: err}
		}
		results = append(results, CandidateResult{
			MachineID:  c.MachineID,
			Placement:  p.placement,
			Start:      p.segments[0].Start.In(calendar.JST),
			Completion: p.completion().In(calendar.JST),
		})
		// 完了時刻が同じなら先の候補を残す（Python の min() と同じ）。
		if best == nil || p.completion().Before(best.completion()) {
			best, bestCand = p, c
		}
	}

	id := bestCand.MachineID
	return PlaceResponse{
		MachineID:  &id,
		Placement:  best.placement,
		Start:      best.segments[0].Start.In(calendar.JST),
		Completion: best.completion().In(calendar.JST),
		Segments:   toIntervals(best.segments),
		Candidates: results,
	}, nil
}

type placed struct {
	placement string
	segments  []calendar.Segment
}

func (p *placed) completion() time.Time { return p.segments[len(p.segments)-1].End }

// placeOnMachine は 1 つの候補設備に置いたときの区間を求める（_select_best_machine の候補ごとの処理）。
func placeOnMachine(req PlaceRequest, c Candidate, cfg *calendar.Config) (*placed, error) {
	if !req.Standalone {
		params := DefaultParams()
		if c.Params != nil {
			params = *c.Params
		}
		// _try_gap_fill: 既存が空ならギャップを作らない（末尾追加へ）。
		if len(c.Existing) > 0 {
			gaps := BuildGaps(req.ProcessStart, c.Existing, params.GuardTimeMinutes)
			if len(gaps) > 0 {
				if segs, ok := GreedyFillGaps(gaps, req.DurationMinutes, params, cfg); ok {
					return &placed{placement: PlacementGapFill, segments: segs}, nil
				}
			}
		}
	}

	// 末尾追加。standalone は既存を無視して process_start からそのまま。
	base := req.ProcessStart
	if !req.Standalone && c.LastEnd != nil && c.LastEnd.After(base) {
		base = *c.LastEnd
	}
	start := calendar.GetNextAvailableStartTime(base, req.DurationMinutes, cfg)
	segs, err := calendar.SplitWorkAcrossDays(start, req.DurationMinutes, cfg)
	if err != nil {
		return nil, err
	}
	return &placed{placement: PlacementAppend, segments: segs}, nil
}

func toIntervals(segs []calendar.Segment) []Interval {
	out := make([]Interval, len(segs))
	for i, s := range segs {
		out[i] = Interval{Start: s.Start.In(calendar.JST), End: s.End.In(calendar.JST)}
	}
	return out
}

// IsRequestError は err が入力の不備かを返す。
func IsRequestError(err error) bool {
	var e *RequestError
	return errors.As(err, &e)
}

// IsCalculationError は err がカレンダー計算の失敗かを返す。
func IsCalculationError(err error) bool {
	var e *CalculationError
	return errors.As(err, &e)
}
