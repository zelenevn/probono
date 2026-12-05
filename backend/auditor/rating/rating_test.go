package rating

import (
	"slices"
	"testing"
)

func repeat(verdict string, n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = verdict
	}
	return out
}

func TestReplay(t *testing.T) {
	// to reaches a start score from 60 with passes only.
	to := func(score int, then ...string) []string {
		return append(repeat(Pass, score-Start), then...)
	}
	tests := []struct {
		name     string
		verdicts []string
		score    int
		delisted bool
	}{
		{"a new provider starts at 60", nil, 60, false},
		{"a pass adds one", []string{Pass}, 61, false},
		{"a fail takes twenty: 40 stays listed", []string{Fail}, 40, false},
		{"passes after a fail", []string{Fail, Pass, Pass, Pass}, 43, false},
		{"a new provider is delisted by its second fail", []string{Fail, Fail}, 20, true},
		{"39 is delisted", to(79, Fail, Fail), 39, true},
		{"40 exactly stays listed", to(80, Fail, Fail), 40, false},
		{"from 80 two fails are not enough", to(80, Fail, Fail), 40, false},
		{"from 80 it takes three", to(80, Fail, Fail, Fail), 20, true},
		{"the cap is 100", to(100, Pass, Pass, Pass), 100, false},
		{"from 100, pass then fail gives 80", to(100, Pass, Fail), 80, false},
		{"from 100, fail then pass gives 81", to(100, Fail, Pass), 81, false},
		{"no floor: the score goes below zero", repeat(Fail, 4), -20, true},
		{"delisted stays delisted above the threshold", append([]string{Fail, Fail}, repeat(Pass, 30)...), 50, true},
		{"an unknown verdict changes nothing", []string{"maybe"}, 60, false},
	}
	for _, tt := range tests {
		score, delisted := Replay(tt.verdicts...)
		if score != tt.score || delisted != tt.delisted {
			t.Errorf("%s: Replay = %d, %v; want %d, %v", tt.name, score, delisted, tt.score, tt.delisted)
		}
	}
}

func TestNextBoundaries(t *testing.T) {
	tests := []struct {
		score   int
		verdict string
		want    int
	}{
		{60, Pass, 61}, {99, Pass, 100}, {100, Pass, 100},
		{60, Fail, 40}, {59, Fail, 39}, {100, Fail, 80}, {10, Fail, -10},
		{-10, Pass, -9},
	}
	for _, tt := range tests {
		if got := Next(tt.score, tt.verdict); got != tt.want {
			t.Errorf("Next(%d, %s) = %d, want %d", tt.score, tt.verdict, got, tt.want)
		}
	}
	for score, want := range map[int]bool{41: false, 40: false, 39: true, 0: true, -20: true} {
		if Delists(score) != want {
			t.Errorf("Delists(%d) = %v", score, !want)
		}
	}
}

func TestTable(t *testing.T) {
	table := NewTable()
	if got := table.Get("a.eth"); got != (Standing{Score: 60}) {
		t.Errorf("unknown provider = %+v", got)
	}
	if _, now := table.Apply("a.eth", Fail, "0.0.1-1-000000001"); now {
		t.Error("delisted at 40")
	}
	s, now := table.Apply("a.eth", Fail, "0.0.1-2-000000002")
	want := Standing{Score: 20, Fails: 2, Delisted: true, Reason: "score 20 after failed audit 0.0.1-2-000000002"}
	if !now || s != want {
		t.Errorf("second fail = %+v, %v; want %+v", s, now, want)
	}
	// Later results still count, and do not delist a second time.
	if s, now := table.Apply("a.eth", Fail, "0.0.1-3-000000003"); now || s.Score != 0 || s.Reason != want.Reason {
		t.Errorf("third fail = %+v, %v", s, now)
	}
	if s, now := table.Apply("a.eth", Pass, "0.0.1-4-000000004"); now || s.Score != 1 || !s.Delisted || s.Passes != 1 {
		t.Errorf("pass after delisting = %+v, %v", s, now)
	}
	if s, _ := table.Apply("a.eth", "maybe", "0.0.1-5-000000005"); s.Score != 1 || s.Passes != 1 || s.Fails != 3 {
		t.Errorf("unknown verdict = %+v", s)
	}

	// Providers do not share a score.
	if s, _ := table.Apply("b.eth", Pass, "0.0.1-6-000000006"); s != (Standing{Score: 61, Passes: 1}) {
		t.Errorf("b.eth = %+v", s)
	}
	table.Delist("b.eth", "by hand")
	table.Delist("b.eth", "again")
	if s := table.Get("b.eth"); s != (Standing{Score: 61, Passes: 1, Delisted: true, Reason: "by hand"}) {
		t.Errorf("b.eth after Delist = %+v", s)
	}
	got := table.Delisted()
	slices.Sort(got)
	if !slices.Equal(got, []string{"a.eth", "b.eth"}) {
		t.Errorf("Delisted = %v", got)
	}
}
