package backendgo_test

import (
	"encoding/json"
	"math"
	"os"
	"testing"
	"time"

	"github.com/HyperGenius/product-planner/backend-go/calendar"
	"github.com/HyperGenius/product-planner/backend-go/scheduler"
)

// golden.json は testdata/gen_golden.py が Python 実装から書き出す。無ければテストを飛ばす。
const goldenPath = "testdata/golden.json"

type cfgJSON struct {
	Holidays []string `json:"holidays"`
	Workdays []string `json:"workdays"`
}

func (c cfgJSON) toConfig() *calendar.Config { return calendar.NewConfig(c.Holidays, c.Workdays) }

type segJSON struct {
	Start string `json:"start"`
	End   string `json:"end"`
}

type expectJSON struct {
	Error bool            `json:"error"`
	Value json.RawMessage `json:"value"`
}

type calCase struct {
	Fn        string     `json:"fn"`
	Config    cfgJSON    `json:"config"`
	Start     string     `json:"start"`
	End       string     `json:"end"`
	WindowEnd string     `json:"window_end"`
	Duration  float64    `json:"duration"`
	Days      int        `json:"days"`
	Expect    expectJSON `json:"expect"`
}

type gapCase struct {
	Config   cfgJSON `json:"config"`
	Origin   string  `json:"origin"`
	Existing []struct {
		Start string `json:"start_datetime"`
		End   string `json:"end_datetime"`
	} `json:"existing"`
	Params struct {
		Guard int `json:"guard_time_minutes"`
		Min   int `json:"min_slot_minutes"`
		Max   int `json:"max_fragments"`
	} `json:"params"`
	Duration   float64   `json:"duration"`
	ExpectGaps []segJSON `json:"expect_gaps"`
	ExpectFill []segJSON `json:"expect_fill"`
}

type placeCase struct {
	Request scheduler.PlaceRequest `json:"request"`
	Expect  struct {
		Error bool                     `json:"error"`
		Value *scheduler.PlaceResponse `json:"value"`
	} `json:"expect"`
}

type golden struct {
	Calendar []calCase   `json:"calendar"`
	Gaps     []gapCase   `json:"gaps"`
	Place    []placeCase `json:"place"`
}

func load(t *testing.T) golden {
	t.Helper()
	b, err := os.ReadFile(goldenPath)
	if err != nil {
		t.Skipf("%s が無いので飛ばす（backend/.venv/bin/python backend-go/testdata/gen_golden.py で作る）", goldenPath)
	}
	var g golden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	return g
}

func mustTime(t *testing.T, s string) time.Time {
	t.Helper()
	tm, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		t.Fatalf("parse %q: %v", s, err)
	}
	return tm
}

// sameInstant は同じ時刻かを比べる（Python の isoformat と Go の表記差は問わない）。
func sameInstant(t *testing.T, want string, got time.Time) bool {
	t.Helper()
	return mustTime(t, want).Equal(got)
}

func sameSegments(t *testing.T, want []segJSON, got []calendar.Segment) bool {
	t.Helper()
	if len(want) != len(got) {
		return false
	}
	for i := range want {
		if !sameInstant(t, want[i].Start, got[i].Start) || !sameInstant(t, want[i].End, got[i].End) {
			return false
		}
	}
	return true
}

func TestCalendarMatchesPython(t *testing.T) {
	g := load(t)
	failed := 0
	report := func(i int, c calCase, msg string) {
		failed++
		if failed <= 20 {
			t.Errorf("case %d %s start=%s dur=%v: %s", i, c.Fn, c.Start, c.Duration, msg)
		}
	}

	for i, c := range g.Calendar {
		cfg := c.Config.toConfig()
		var start time.Time
		if c.Start != "" {
			start = mustTime(t, c.Start)
		}

		switch c.Fn {
		case "next_work_start":
			var want string
			_ = json.Unmarshal(c.Expect.Value, &want)
			if !sameInstant(t, want, calendar.GetNextWorkStart(start, cfg)) {
				report(i, c, "mismatch")
			}
		case "next_available_start":
			var want string
			_ = json.Unmarshal(c.Expect.Value, &want)
			if !sameInstant(t, want, calendar.GetNextAvailableStartTime(start, 0, cfg)) {
				report(i, c, "mismatch")
			}
		case "remaining_work_minutes":
			got, err := calendar.CalculateRemainingWorkMinutes(start, cfg)
			if c.Expect.Error != (err != nil) {
				report(i, c, "error mismatch")
				continue
			}
			if err == nil {
				var want float64
				_ = json.Unmarshal(c.Expect.Value, &want)
				if math.Abs(want-got) > 1e-9 {
					report(i, c, "value mismatch")
				}
			}
		case "calculate_end_time":
			got, err := calendar.CalculateEndTime(start, c.Duration, cfg)
			if c.Expect.Error != (err != nil) {
				report(i, c, "error mismatch")
				continue
			}
			if err == nil {
				var want string
				_ = json.Unmarshal(c.Expect.Value, &want)
				if !sameInstant(t, want, got) {
					report(i, c, "value mismatch")
				}
			}
		case "split_across_days":
			got, err := calendar.SplitWorkAcrossDays(start, c.Duration, cfg)
			if c.Expect.Error != (err != nil) {
				report(i, c, "error mismatch")
				continue
			}
			if err == nil {
				var want []segJSON
				_ = json.Unmarshal(c.Expect.Value, &want)
				if !sameSegments(t, want, got) {
					report(i, c, "segments mismatch")
				}
			}
		case "split_in_window":
			got, rem := calendar.SplitWorkInWindow(start, mustTime(t, c.WindowEnd), c.Duration, cfg)
			var want struct {
				Segments  []segJSON `json:"segments"`
				Remaining float64   `json:"remaining"`
			}
			_ = json.Unmarshal(c.Expect.Value, &want)
			if !sameSegments(t, want.Segments, got) || math.Abs(want.Remaining-rem) > 1e-9 {
				report(i, c, "mismatch")
			}
		case "count_working_minutes":
			var want float64
			_ = json.Unmarshal(c.Expect.Value, &want)
			if math.Abs(want-calendar.CountWorkingMinutes(start, mustTime(t, c.End), cfg)) > 1e-9 {
				report(i, c, "mismatch")
			}
		case "add_working_days":
			var want string
			_ = json.Unmarshal(c.Expect.Value, &want)
			if !sameInstant(t, want, calendar.AddWorkingDays(start, c.Days, cfg)) {
				report(i, c, "mismatch")
			}
		default:
			t.Fatalf("unknown fn %q", c.Fn)
		}
	}
	t.Logf("%d cases, %d mismatches", len(g.Calendar), failed)
	if failed > 0 {
		t.Fatalf("%d cases differ from the Python implementation", failed)
	}
}

func TestGapsMatchPython(t *testing.T) {
	g := load(t)
	for i, c := range g.Gaps {
		cfg := c.Config.toConfig()
		existing := make([]scheduler.Existing, len(c.Existing))
		for j, e := range c.Existing {
			existing[j] = scheduler.Existing{Start: mustTime(t, e.Start), End: mustTime(t, e.End)}
		}
		gaps := scheduler.BuildGaps(mustTime(t, c.Origin), existing, c.Params.Guard)
		if !sameSegments(t, c.ExpectGaps, gaps) {
			t.Errorf("gap case %d: gaps differ", i)
			continue
		}
		params := scheduler.Params{GuardTimeMinutes: c.Params.Guard, MinSlotMinutes: c.Params.Min, MaxFragments: c.Params.Max}
		fill, ok := scheduler.GreedyFillGaps(gaps, c.Duration, params, cfg)
		if ok != (c.ExpectFill != nil) {
			t.Errorf("gap case %d: fill ok=%v, want %v", i, ok, c.ExpectFill != nil)
			continue
		}
		if ok && !sameSegments(t, c.ExpectFill, fill) {
			t.Errorf("gap case %d: fill segments differ", i)
		}
	}
	t.Logf("%d gap cases", len(g.Gaps))
}

// PlaceProcess（_select_best_machine）を Python と比べる（Issue #765）。
func TestPlaceProcessMatchesPython(t *testing.T) {
	g := load(t)
	if len(g.Place) == 0 {
		t.Fatal("golden.json に place が無い。gen_golden.py で作り直す")
	}
	failed := 0
	for i, c := range g.Place {
		got, err := scheduler.PlaceProcess(c.Request)
		if c.Expect.Error != (err != nil) {
			failed++
			t.Errorf("place case %d: error ok=%v, want %v (%v)", i, err != nil, c.Expect.Error, err)
			continue
		}
		if err != nil {
			continue
		}
		if msg := diffPlace(t, *c.Expect.Value, got); msg != "" {
			failed++
			if failed <= 20 {
				t.Errorf("place case %d: %s", i, msg)
			}
		}
	}
	t.Logf("%d place cases, %d mismatches", len(g.Place), failed)
	if failed > 0 {
		t.Fatalf("%d place cases differ from the Python implementation", failed)
	}
}

func diffPlace(t *testing.T, want, got scheduler.PlaceResponse) string {
	t.Helper()
	if (want.MachineID == nil) != (got.MachineID == nil) || (want.MachineID != nil && *want.MachineID != *got.MachineID) {
		return "machine_id differs"
	}
	if want.Placement != got.Placement {
		return "placement differs: want " + want.Placement + ", got " + got.Placement
	}
	if !want.Start.Equal(got.Start) || !want.Completion.Equal(got.Completion) {
		return "start/completion differ"
	}
	if len(want.Segments) != len(got.Segments) {
		return "segment count differs"
	}
	for i := range want.Segments {
		if !want.Segments[i].Start.Equal(got.Segments[i].Start) || !want.Segments[i].End.Equal(got.Segments[i].End) {
			return "segments differ"
		}
	}
	if len(want.Candidates) != len(got.Candidates) {
		return "candidate count differs"
	}
	for i := range want.Candidates {
		w, g := want.Candidates[i], got.Candidates[i]
		if w.MachineID != g.MachineID || w.Placement != g.Placement || !w.Start.Equal(g.Start) || !w.Completion.Equal(g.Completion) {
			return "candidates differ"
		}
	}
	return ""
}
