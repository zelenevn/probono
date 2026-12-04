package shared

import (
	"slices"
	"testing"
)

func TestInvalidFixtureFoldersAreKnownReasonCodes(t *testing.T) {
	for _, f := range loadFixtures(t) {
		if f.expected != "ok" && !slices.Contains(ReasonCodes, ReasonCode(f.expected)) {
			t.Errorf("%s: %s is not a reason code", f.path, f.expected)
		}
	}
}

func TestDeadlineOrder(t *testing.T) {
	request := GrantRequest{
		V: 1, Type: "grant.request", GrantID: "deadline-01", Lab: "lab-a.probono.eth",
		Title: "t", SpecURI: "https://example.org/s", SpecHash: "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
		Plan:   []PlanLine{{Provider: "node-1.probono.eth", Model: "m", Calls: 2, UnitPrice: "5"}},
		Budget: "10", FundBy: 1796400000, SpendBy: 1796400000, Account: "0.0.11719024",
	}
	if _, err := EncodeMessage(request); err != nil {
		t.Fatalf("equal deadlines refused: %v", err)
	}
	request.FundBy = request.SpendBy + 1
	if _, err := EncodeMessage(request); reasonOf(err) != DeadlineOrder {
		t.Fatalf("expected deadline_order, got %v", err)
	}
}
