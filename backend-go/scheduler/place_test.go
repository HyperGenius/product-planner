package scheduler_test

import (
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/HyperGenius/product-planner/backend-go/scheduler"
)

// 例は docs/features/go-compute-service/examples/ にある。期待値は Python 実装（_select_best_machine）を
// 実行して作ったもので、golden.json（Git に入れない）と違い、リポジトリに入っているので常に動く。
const examplesDir = "../../docs/features/go-compute-service/examples"

func mustParse(t *testing.T, s string) time.Time {
	t.Helper()
	tm, err := time.Parse(time.RFC3339, s)
	if err != nil {
		t.Fatalf("parse %q: %v", s, err)
	}
	return tm
}

func TestPlaceProcessExamples(t *testing.T) {
	files, err := filepath.Glob(filepath.Join(examplesDir, "*.request.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("例が見つからない: %v", err)
	}
	for _, f := range files {
		name := strings.TrimSuffix(filepath.Base(f), ".request.json")
		t.Run(name, func(t *testing.T) {
			var req scheduler.PlaceRequest
			readJSON(t, f, &req)
			var want scheduler.PlaceResponse
			readJSON(t, strings.Replace(f, ".request.json", ".response.json", 1), &want)

			got, err := scheduler.PlaceProcess(req)
			if err != nil {
				t.Fatal(err)
			}
			assertSameResponse(t, want, got)
		})
	}
}

func readJSON(t *testing.T, path string, v any) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, v); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
}

func assertSameResponse(t *testing.T, want, got scheduler.PlaceResponse) {
	t.Helper()
	if (want.MachineID == nil) != (got.MachineID == nil) || (want.MachineID != nil && *want.MachineID != *got.MachineID) {
		t.Errorf("machine_id: want %v, got %v", want.MachineID, got.MachineID)
	}
	if want.Placement != got.Placement {
		t.Errorf("placement: want %s, got %s", want.Placement, got.Placement)
	}
	if !want.Start.Equal(got.Start) || !want.Completion.Equal(got.Completion) {
		t.Errorf("start/completion: want %s..%s, got %s..%s", want.Start, want.Completion, got.Start, got.Completion)
	}
	if len(want.Segments) != len(got.Segments) {
		t.Fatalf("segments: want %d, got %d", len(want.Segments), len(got.Segments))
	}
	for i := range want.Segments {
		if !want.Segments[i].Start.Equal(got.Segments[i].Start) || !want.Segments[i].End.Equal(got.Segments[i].End) {
			t.Errorf("segments[%d]: want %v, got %v", i, want.Segments[i], got.Segments[i])
		}
	}
	if len(want.Candidates) != len(got.Candidates) {
		t.Fatalf("candidates: want %d, got %d", len(want.Candidates), len(got.Candidates))
	}
	for i := range want.Candidates {
		w, g := want.Candidates[i], got.Candidates[i]
		if w.MachineID != g.MachineID || w.Placement != g.Placement || !w.Start.Equal(g.Start) || !w.Completion.Equal(g.Completion) {
			t.Errorf("candidates[%d]: want %+v, got %+v", i, w, g)
		}
	}
}

// standalone は、既存スケジュールを空・last_end を null にした通常の呼び出しと同じ結果になる（#763 の持ち越し）。
func TestStandaloneEqualsEmptyCandidate(t *testing.T) {
	starts := []string{
		"2026-12-14T09:00:00+09:00", "2026-12-14T12:30:00+09:00", "2026-12-14T17:30:00+09:00",
		"2026-12-12T10:00:00+09:00", "2026-12-15T08:00:00+09:00",
	}
	durations := []float64{0.5, 60, 240, 420, 420.005, 900, 2000}
	cal := &scheduler.CalendarJSON{Holidays: []string{"2026-12-16"}}
	busy := []scheduler.Existing{{Start: mustParse(t, "2026-12-14T09:00:00+09:00"), End: mustParse(t, "2026-12-14T17:00:00+09:00")}}
	lastEnd := mustParse(t, "2026-12-14T17:00:00+09:00")

	for _, s := range starts {
		for _, d := range durations {
			standalone, err := scheduler.PlaceProcess(scheduler.PlaceRequest{
				ProcessStart: mustParse(t, s), DurationMinutes: d, Standalone: true, Calendar: cal,
				// standalone では無視されるはずの事実を入れておく
				Candidates: []scheduler.Candidate{{MachineID: 1, Existing: busy, LastEnd: &lastEnd}},
			})
			if err != nil {
				t.Fatal(err)
			}
			empty, err := scheduler.PlaceProcess(scheduler.PlaceRequest{
				ProcessStart: mustParse(t, s), DurationMinutes: d, Calendar: cal,
				Candidates: []scheduler.Candidate{{MachineID: 1}},
			})
			if err != nil {
				t.Fatal(err)
			}
			assertSameResponse(t, empty, standalone)
		}
	}
}

// 完了時刻が同じ候補は、リクエストの並びで先の設備を選ぶ（Python の min() と同じ）。
func TestTieKeepsFirstCandidate(t *testing.T) {
	mk := func(first, second int64) scheduler.PlaceRequest {
		return scheduler.PlaceRequest{
			ProcessStart: mustParse(t, "2026-12-14T09:00:00+09:00"), DurationMinutes: 120,
			Candidates: []scheduler.Candidate{{MachineID: first}, {MachineID: second}},
		}
	}
	for _, order := range [][2]int64{{7, 5}, {5, 7}} {
		got, err := scheduler.PlaceProcess(mk(order[0], order[1]))
		if err != nil {
			t.Fatal(err)
		}
		if got.MachineID == nil || *got.MachineID != order[0] {
			t.Errorf("order %v: got %v, want %d", order, got.MachineID, order[0])
		}
	}
}

func TestValidate(t *testing.T) {
	ok := func() scheduler.PlaceRequest {
		return scheduler.PlaceRequest{
			ProcessStart: mustParse(t, "2026-12-14T09:00:00+09:00"), DurationMinutes: 60,
			Candidates: []scheduler.Candidate{{MachineID: 1, Existing: []scheduler.Existing{
				{Start: mustParse(t, "2026-12-14T09:00:00+09:00"), End: mustParse(t, "2026-12-14T10:00:00+09:00")},
				{Start: mustParse(t, "2026-12-14T11:00:00+09:00"), End: mustParse(t, "2026-12-14T12:00:00+09:00")},
			}}},
		}
	}
	if err := scheduler.Validate(ok()); err != nil {
		t.Fatalf("正しい入力が弾かれた: %v", err)
	}

	cases := []struct {
		name  string
		mut   func(*scheduler.PlaceRequest)
		field string
	}{
		{"duration 0", func(r *scheduler.PlaceRequest) { r.DurationMinutes = 0 }, "duration_minutes"},
		{"duration 負", func(r *scheduler.PlaceRequest) { r.DurationMinutes = -1 }, "duration_minutes"},
		{"duration NaN", func(r *scheduler.PlaceRequest) { r.DurationMinutes = math.NaN() }, "duration_minutes"},
		{"duration Inf", func(r *scheduler.PlaceRequest) { r.DurationMinutes = math.Inf(1) }, "duration_minutes"},
		{"process_start なし", func(r *scheduler.PlaceRequest) { r.ProcessStart = time.Time{} }, "process_start"},
		{"machine_id 重複", func(r *scheduler.PlaceRequest) {
			r.Candidates = append(r.Candidates, scheduler.Candidate{MachineID: 1})
		}, "candidates[1].machine_id"},
		{"start >= end", func(r *scheduler.PlaceRequest) {
			e := &r.Candidates[0].Existing[0]
			e.End = e.Start
		}, "candidates[0].existing[0]"},
		{"昇順でない", func(r *scheduler.PlaceRequest) {
			ex := r.Candidates[0].Existing
			ex[0], ex[1] = ex[1], ex[0]
		}, "candidates[0].existing[1].start"},
		{"max_fragments 0", func(r *scheduler.PlaceRequest) {
			r.Candidates[0].Params = &scheduler.Params{MaxFragments: 0}
		}, "candidates[0].params"},
		{"guard 負", func(r *scheduler.PlaceRequest) {
			r.Candidates[0].Params = &scheduler.Params{GuardTimeMinutes: -1, MaxFragments: 10}
		}, "candidates[0].params"},
		{"request_id が長すぎる", func(r *scheduler.PlaceRequest) { r.RequestID = strings.Repeat("あ", scheduler.MaxRequestIDLength+1) }, "request_id"},
		{"日付の形式", func(r *scheduler.PlaceRequest) {
			r.Calendar = &scheduler.CalendarJSON{Holidays: []string{"2026-13-40"}}
		}, "calendar.holidays[0]"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			req := ok()
			c.mut(&req)
			err := scheduler.Validate(req)
			var re *scheduler.RequestError
			if !errors.As(err, &re) {
				t.Fatalf("RequestError を期待したが %v", err)
			}
			if re.Field != c.field {
				t.Errorf("field: want %s, got %s", c.field, re.Field)
			}
			// PlaceProcess も同じ入力の不備で失敗する
			if _, err := scheduler.PlaceProcess(req); !scheduler.IsRequestError(err) {
				t.Errorf("PlaceProcess が入力の不備を返さない: %v", err)
			}
		})
	}
}

// start が等しい既存は昇順として受け付ける（DB の order by start_datetime と同じ）。
func TestValidateAllowsEqualStarts(t *testing.T) {
	s := mustParse(t, "2026-12-14T09:00:00+09:00")
	req := scheduler.PlaceRequest{ProcessStart: s, DurationMinutes: 60, Candidates: []scheduler.Candidate{{MachineID: 1, Existing: []scheduler.Existing{
		{Start: s, End: s.Add(time.Hour)}, {Start: s, End: s.Add(2 * time.Hour)},
	}}}}
	if err := scheduler.Validate(req); err != nil {
		t.Fatal(err)
	}
}

func TestParamsDefaultsOnDecode(t *testing.T) {
	var p scheduler.Params
	if err := json.Unmarshal([]byte(`{"guard_time_minutes": 15}`), &p); err != nil {
		t.Fatal(err)
	}
	if p.GuardTimeMinutes != 15 || p.MinSlotMinutes != 0 || p.MaxFragments != 10 {
		t.Errorf("既定値が入っていない: %+v", p)
	}
}

func TestNaiveDatetimeIsRejectedOnDecode(t *testing.T) {
	var req scheduler.PlaceRequest
	err := json.Unmarshal([]byte(`{"process_start":"2026-12-14T09:00:00","duration_minutes":60,"candidates":[]}`), &req)
	if err == nil {
		t.Fatal("オフセットの無い日時が受け付けられた")
	}
}
