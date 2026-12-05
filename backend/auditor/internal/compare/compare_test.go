package compare

import (
	"strings"
	"testing"
)

func TestWords(t *testing.T) {
	tests := []struct {
		name, a, b string
		want       int
	}{
		{"two empty texts", "", "", 1000},
		{"only white space on both sides", " \n", "\t", 1000},
		{"equal texts", "the cat sat", "the cat sat", 1000},
		{"white space does not count", "the  cat\nsat", " the cat sat ", 1000},
		{"one empty text", "", "the cat sat", 0},
		{"nothing in common", "a b c", "x y z", 0},
		{"one word of four replaced", "the cat sat down", "the dog sat down", 750},
		{"one word of three replaced: 333.3 rounds to 333", "the cat sat", "the dog sat", 667},
		{"two words of three differ: 666.7 rounds to 667", "the cat sat", "a dog sat", 333},
		{"one word added to seven: 125 exactly", "a b c d e f g", "a b c d e f g h", 875},
		{"half rounds up: one of two", "a b", "a c", 500},
		{"an insertion in the middle", "a b c d", "a x b c d", 800},
		{"case matters", "The cat", "the cat", 500},
		{"a truncated answer", strings.Repeat("w ", 10), strings.Repeat("w ", 4), 400},
	}
	var m Metric = Words{}
	for _, tt := range tests {
		if got := m.Similarity(tt.a, tt.b); got != tt.want {
			t.Errorf("%s: Similarity = %d, want %d", tt.name, got, tt.want)
		}
		if got := m.Similarity(tt.b, tt.a); got != tt.want {
			t.Errorf("%s, swapped: Similarity = %d, want %d", tt.name, got, tt.want)
		}
	}
	if m.Name() == "" {
		t.Error("the metric has no name")
	}
}

func TestDistance(t *testing.T) {
	f := strings.Fields
	tests := []struct {
		a, b string
		want int
	}{
		{"", "", 0}, {"a", "", 1}, {"a b c", "a b c", 0},
		{"k i t t e n", "s i t t i n g", 3},
		{"a b c", "c b a", 2},
	}
	for _, tt := range tests {
		if got := distance(f(tt.a), f(tt.b)); got != tt.want {
			t.Errorf("distance(%q, %q) = %d, want %d", tt.a, tt.b, got, tt.want)
		}
	}
}
