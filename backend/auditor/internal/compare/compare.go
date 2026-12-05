// Package compare measures how close a reference answer is to the answer a
// provider gave. The verdict of an audit does not use it yet: that is the
// exact match of the response hashes.
package compare

import "strings"

// Metric scores two texts per mille: 1000 for texts it holds equal, 0 for
// texts with nothing in common.
type Metric interface {
	// Name identifies the metric in the audit record.
	Name() string
	Similarity(a, b string) int
}

// Words is the default metric: 1000 - round(1000 * d / max(len(a), len(b))),
// where the texts are split into words with strings.Fields and d is the
// Levenshtein distance between the two word lists. Two texts without words
// score 1000.
type Words struct{}

func (Words) Name() string { return "word-levenshtein" }

func (Words) Similarity(a, b string) int {
	x, y := strings.Fields(a), strings.Fields(b)
	longest := max(len(x), len(y))
	if longest == 0 {
		return 1000
	}
	d := distance(x, y)
	// Rounded half up, in integers.
	return 1000 - (2000*d+longest)/(2*longest)
}

// distance is the Levenshtein distance between two word lists: the fewest
// insertions, deletions and substitutions of a word that turn one into the
// other. It keeps one row of the table.
func distance(a, b []string) int {
	if len(a) < len(b) {
		a, b = b, a
	}
	row := make([]int, len(b)+1)
	for j := range row {
		row[j] = j
	}
	for i := 1; i <= len(a); i++ {
		diagonal := row[0]
		row[0] = i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			next := min(row[j]+1, row[j-1]+1, diagonal+cost)
			diagonal = row[j]
			row[j] = next
		}
	}
	return row[len(b)]
}
