package shared

import "testing"

func TestCheckBudget(t *testing.T) {
	line := func(calls int64, unitPrice string) PlanLine {
		return PlanLine{Provider: "node-1.probono.eth", Model: "m", Calls: calls, UnitPrice: unitPrice}
	}
	cases := map[string]struct {
		budget string
		plan   []PlanLine
		want   bool
	}{
		"equal":              {"25000", []PlanLine{line(2, "10000"), line(1, "5000")}, true},
		"one unit too much":  {"25001", []PlanLine{line(2, "10000"), line(1, "5000")}, false},
		"above 64 bits":      {"90071992547409909990992800745259009", []PlanLine{line(9007199254740991, "9999999999999999999")}, true},
		"above 64 bits, off": {"90071992547409909990992800745259010", []PlanLine{line(9007199254740991, "9999999999999999999")}, false},
		"malformed amount":   {"12x", []PlanLine{line(1, "12")}, false},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			if got := CheckBudget(GrantRequest{Budget: c.budget, Plan: c.plan}); got != c.want {
				t.Fatalf("got %v", got)
			}
		})
	}
}
