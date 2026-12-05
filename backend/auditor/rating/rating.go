// Package rating is the rule that turns a provider's audit results into its
// score.
//
// The score is not stored anywhere: it is a pure function of the ordered
// sequence of the auditor's own audit.result messages for the provider on the
// receipt log. Anyone who reads the topic and wants the same scores must
// apply the same rule with the same constants, to the messages in the order
// of their sequence numbers, counting only messages paid for by the auditor's
// account and only the first audit.result per payment. Order matters because
// of the cap: from 100, a pass and then a fail give 80, a fail and then a
// pass 81.
package rating

import "fmt"

const (
	// Start is the score of a provider with no audit results.
	Start = 60
	// PassGain is added for a pass.
	PassGain = 1
	// Max caps the score: a pass at Max changes nothing.
	Max = 100
	// FailLoss is taken off for a fail. There is no floor: a score can go
	// below zero, and a provider there is as delisted as one at 39.
	FailLoss = 20
	// DelistBelow delists: a provider whose score drops below it is delisted,
	// and stays delisted whatever its later results are. A score of exactly
	// DelistBelow stays listed.
	DelistBelow = 40
)

// The two verdicts of an audit.result.
const (
	Pass = "pass"
	Fail = "fail"
)

// Next is the score after one more verdict. Any verdict other than Pass or
// Fail leaves the score as it is.
func Next(score int, verdict string) int {
	switch verdict {
	case Pass:
		return min(score+PassGain, max(score, Max))
	case Fail:
		return score - FailLoss
	}
	return score
}

// Delists reports whether a score delists its provider.
func Delists(score int) bool {
	return score < DelistBelow
}

// Reason is the reason a provider.delisted carries when a failed audit of the
// payment txID took the score below DelistBelow.
func Reason(score int, txID string) string {
	return fmt.Sprintf("score %d after failed audit %s", score, txID)
}

// Replay is the score after the verdicts in order, from Start, and whether
// the provider was delisted on the way.
func Replay(verdicts ...string) (score int, delisted bool) {
	score = Start
	for _, verdict := range verdicts {
		score = Next(score, verdict)
		delisted = delisted || Delists(score)
	}
	return score, delisted
}

// Standing is one provider's place in the table.
type Standing struct {
	Score  int
	Passes int
	Fails  int
	// Delisted is set when the score first drops below DelistBelow, or by
	// Table.Delist, and never cleared.
	Delisted bool
	// Reason says why, for the provider.delisted message.
	Reason string
}

// Table holds the standing of every provider that has a result. It is not
// safe for concurrent use.
type Table struct {
	standings map[string]*Standing
}

func NewTable() *Table {
	return &Table{standings: make(map[string]*Standing)}
}

// Get is the provider's standing; a provider with no results is at Start.
func (t *Table) Get(provider string) Standing {
	if s, ok := t.standings[provider]; ok {
		return *s
	}
	return Standing{Score: Start}
}

func (t *Table) standing(provider string) *Standing {
	s, ok := t.standings[provider]
	if !ok {
		s = &Standing{Score: Start}
		t.standings[provider] = s
	}
	return s
}

// Apply counts one audit result and returns the new standing. delistedNow is
// true when this result is the one that delisted the provider. txID is the
// audited payment; it goes into the reason.
func (t *Table) Apply(provider, verdict, txID string) (standing Standing, delistedNow bool) {
	s := t.standing(provider)
	switch verdict {
	case Pass:
		s.Passes++
	case Fail:
		s.Fails++
	default:
		return *s, false
	}
	s.Score = Next(s.Score, verdict)
	if Delists(s.Score) && !s.Delisted {
		s.Delisted = true
		s.Reason = Reason(s.Score, txID)
		delistedNow = true
	}
	return *s, delistedNow
}

// Delist marks a provider delisted without touching its score: the auditor's
// account posted a provider.delisted for it. The first reason is kept.
func (t *Table) Delist(provider, reason string) {
	s := t.standing(provider)
	if !s.Delisted {
		s.Delisted = true
		s.Reason = reason
	}
}

// Delisted lists the delisted providers, in no particular order.
func (t *Table) Delisted() []string {
	var names []string
	for name, s := range t.standings {
		if s.Delisted {
			names = append(names, name)
		}
	}
	return names
}

// Providers lists every provider with a result or a delisting, in no
// particular order.
func (t *Table) Providers() []string {
	names := make([]string, 0, len(t.standings))
	for name := range t.standings {
		names = append(names, name)
	}
	return names
}
