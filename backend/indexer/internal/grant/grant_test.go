package grant

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/zelenevn/probono/backend/indexer/internal/defs"
	"github.com/zelenevn/probono/backend/indexer/internal/fixtures"
	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
)

// The first two grant.request messages on the testnet request feed
// 0.0.11726411, as the policy signer's network test posted them from
// 0.0.11728963.
const (
	validRequest = `{"account":"0.0.11728969","budget":"20000","fundBy":1796392307,"grantId":"grant-bf5599b2d4d33f01",` +
		`"lab":"lab-signer-test.probono.eth",` +
		`"plan":[{"calls":2,"model":"test-model","provider":"node-1.probono.eth","unitPrice":"10000"}],` +
		`"specHash":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",` +
		`"specUri":"https://example.org/specs/signer-network-test.md","spendBy":1796395907,` +
		`"title":"Policy signer network test","type":"grant.request","v":1}`
	secondRequest = `{"account":"0.0.11728979","budget":"20000","fundBy":1796390537,"grantId":"grant-618cd77275eef0b0",` +
		`"lab":"lab-signer-test.probono.eth",` +
		`"plan":[{"calls":2,"model":"test-model","provider":"node-1.probono.eth","unitPrice":"10000"}],` +
		`"specHash":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",` +
		`"specUri":"https://example.org/specs/signer-network-test.md","spendBy":1796394137,` +
		`"title":"Policy signer network test","type":"grant.request","v":1}`
)

// validTerms are the terms of validRequest.
var validTerms = Terms{
	GrantID:  "grant-bf5599b2d4d33f01",
	Lab:      "lab-signer-test.probono.eth",
	Title:    "Policy signer network test",
	SpecURI:  "https://example.org/specs/signer-network-test.md",
	SpecHash: strings.Repeat("c", 64),
	Plan:     []PlanLine{{Provider: "node-1.probono.eth", Model: "test-model", Calls: 2, UnitPrice: "10000"}},
	Budget:   "20000",
	FundBy:   1796392307,
	SpendBy:  1796395907,
	Account:  "0.0.11728969",
}

// Notices about the first testnet grant, canonical.
const (
	validResult = `{"grantId":"grant-bf5599b2d4d33f01",` +
		`"resultHash":"e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5",` +
		`"resultUri":"https://example.org/results/signer-network-test.json","type":"grant.result","v":1}`
	validClosed = `{"grantId":"grant-bf5599b2d4d33f01",` +
		`"refunds":[{"amount":"10000","to":"0.0.11728963","txId":"0.0.11700642-1796395908-000000001"}],` +
		`"spent":"10000","type":"grant.closed","v":1}`
)

// lenient reads a message with encoding/json alone, which matches keys to
// field names in any case and skips the keys it has no field for: a reading
// apart from the parser's, to compare its fields with.
func lenient[T any](t *testing.T, message string) T {
	t.Helper()
	var v T
	if err := json.Unmarshal([]byte(message), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestParseRequestAcceptsTheSharedFixtures(t *testing.T) {
	seen := 0
	for name, canonical := range fixtures.Canonical(t) {
		if !strings.HasPrefix(name, requestType+"/valid/") {
			continue
		}
		seen++
		terms, err := ParseRequest([]byte(canonical))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if want := lenient[Terms](t, canonical); !reflect.DeepEqual(terms, want) {
			t.Errorf("%s: terms = %+v, want %+v", name, terms, want)
		}
	}
	if seen == 0 {
		t.Error("no grant.request fixtures found")
	}
}

func TestParseNoticeAcceptsTheSharedFixtures(t *testing.T) {
	seen := map[string]int{}
	for name, canonical := range fixtures.Canonical(t) {
		kind, _, _ := strings.Cut(name, "/")
		if (kind != Result && kind != Closed) || !strings.HasPrefix(name, kind+"/valid/") {
			continue
		}
		seen[kind]++
		fields, err := ParseNotice([]byte(canonical))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if want := lenient[NoticeFields](t, canonical); fields != want || fields.Type != kind {
			t.Errorf("%s: fields = %+v, want %+v", name, fields, want)
		}
	}
	if seen[Result] == 0 || seen[Closed] == 0 {
		t.Errorf("fixtures found: %v", seen)
	}
}

// Other message types share the feed; none of them is a request or a notice,
// and a request is no notice nor the other way round.
func TestParseRefusesOtherMessageTypes(t *testing.T) {
	others := 0
	for name, canonical := range fixtures.Canonical(t) {
		kind, _, _ := strings.Cut(name, "/")
		if kind != requestType && kind != Result && kind != Closed {
			others++
		}
		if _, err := ParseRequest([]byte(canonical)); err == nil && kind != requestType {
			t.Errorf("%s was read as a grant.request", name)
		}
		if _, err := ParseNotice([]byte(canonical)); err == nil && kind != Result && kind != Closed {
			t.Errorf("%s was read as a notice", name)
		}
	}
	if others == 0 {
		t.Error("no fixtures of other types found")
	}
}

// The invalid fixtures are written for people, with whitespace. Each is
// written canonically here, so it is refused for what it holds, not for its
// layout.
func TestParseRefusesTheSharedInvalidFixtures(t *testing.T) {
	parsers := map[string]func([]byte) error{
		requestType: func(p []byte) error { _, err := ParseRequest(p); return err },
		Result:      func(p []byte) error { _, err := ParseNotice(p); return err },
		Closed:      func(p []byte) error { _, err := ParseNotice(p); return err },
	}
	if _, err := os.Stat(fixtures.Dir); err != nil {
		t.Skipf("shared fixtures are not here: %v", err)
	}
	for kind, parse := range parsers {
		paths, err := filepath.Glob(filepath.Join(fixtures.Dir, kind, "invalid", "*", "*.json"))
		if err != nil {
			t.Fatal(err)
		}
		if len(paths) == 0 {
			t.Errorf("no invalid %s fixtures found", kind)
		}
		for _, path := range paths {
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			payload := fixtures.Canonicalize(t, raw)
			name := kind + "/" + filepath.Base(filepath.Dir(path)) + "/" + filepath.Base(path)
			switch err := parse(payload); {
			case err == nil:
				t.Errorf("%s was accepted: %s", name, payload)
			case errors.Is(err, errNotCanonical):
				t.Errorf("%s was refused only for its layout", name)
			}
		}
	}
}

// in replaces the first old in message with new, and fails the test when old
// is not there, so a case never passes for a replacement that did not happen.
func in(t *testing.T, message, old, new string) string {
	t.Helper()
	if !strings.Contains(message, old) {
		t.Fatalf("%q is not in %s", old, message)
	}
	return strings.Replace(message, old, new, 1)
}

// sizedRequest is validRequest grown to exactly n bytes, still valid but for
// its size: the longest title and specUri, the rest of n in the model.
func sizedRequest(t *testing.T, n int) string {
	t.Helper()
	long := in(t, validRequest, `"title":"Policy signer network test"`, `"title":"`+strings.Repeat("🧪", maxTitleLength)+`"`)
	long = in(t, long, `"specUri":"https://example.org/specs/signer-network-test.md"`,
		`"specUri":"https://example.org/`+strings.Repeat("s", defs.MaxURILength-len("https://example.org/"))+`"`)
	room := n - len(in(t, long, `"model":"test-model"`, `"model":""`))
	model := strings.Repeat("🧪", room/4) + strings.Repeat("m", room%4)
	if count := len([]rune(model)); count < 1 || count > defs.MaxModelLength {
		t.Fatalf("%d bytes need a model of %d code points", n, count)
	}
	payload := in(t, long, `"model":"test-model"`, `"model":"`+model+`"`)
	if len(payload) != n {
		t.Fatalf("built %d bytes, want %d", len(payload), n)
	}
	return payload
}

func TestParseRequestAcceptsATestnetRequest(t *testing.T) {
	terms, err := ParseRequest([]byte(validRequest))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(terms, validTerms) {
		t.Errorf("terms = %+v, want %+v", terms, validTerms)
	}
	terms, err = ParseRequest([]byte(secondRequest))
	if err != nil {
		t.Fatal(err)
	}
	if terms.GrantID != "grant-618cd77275eef0b0" || terms.Account != "0.0.11728979" ||
		terms.FundBy != 1796390537 || terms.SpendBy != 1796394137 {
		t.Errorf("second request: %+v", terms)
	}
}

// Requests at the edges of the schema and the rules, each canonical.
func TestParseRequestAccepts(t *testing.T) {
	plan := `"plan":[{"calls":2,"model":"test-model","provider":"node-1.probono.eth","unitPrice":"10000"}]`
	withPlan := func(budget, lines string) string {
		return in(t, in(t, validRequest, `"budget":"20000"`, `"budget":"`+budget+`"`), plan, `"plan":[`+lines+`]`)
	}
	line := func(calls, unitPrice string) string {
		return `{"calls":` + calls + `,"model":"test-model","provider":"node-1.probono.eth","unitPrice":"` + unitPrice + `"}`
	}
	tests := map[string]struct {
		payload string
		check   func(Terms) bool
	}{
		"fundBy equal to spendBy": {
			in(t, validRequest, `"fundBy":1796392307`, `"fundBy":1796395907`),
			func(x Terms) bool { return x.FundBy == 1796395907 && x.SpendBy == 1796395907 },
		},
		"times 0 and 2^53-1": {
			in(t, in(t, validRequest, `"fundBy":1796392307`, `"fundBy":0`), `"spendBy":1796395907`, `"spendBy":9007199254740991`),
			func(x Terms) bool { return x.FundBy == 0 && x.SpendBy == defs.MaxInteger },
		},
		"a title of 80 three-byte code points": {
			in(t, validRequest, `"title":"Policy signer network test"`, `"title":"`+strings.Repeat("研", 80)+`"`),
			func(x Terms) bool { return x.Title == strings.Repeat("研", 80) },
		},
		"a title of 80 four-byte code points": {
			in(t, validRequest, `"title":"Policy signer network test"`, `"title":"`+strings.Repeat("🧪", 80)+`"`),
			func(x Terms) bool { return x.Title == strings.Repeat("🧪", 80) },
		},
		"a title of 1 code point": {
			in(t, validRequest, `"title":"Policy signer network test"`, `"title":"P"`),
			func(x Terms) bool { return x.Title == "P" },
		},
		// Escaped the RFC 8785 way: quote, backslash, control characters
		// only, \u00xx in lower case.
		"an escaped title": {
			in(t, validRequest, `"title":"Policy signer network test"`, `"title":"a\"b\\c\n<&>/\u001f`+"\x7f"+` é"`),
			func(x Terms) bool { return x.Title == "a\"b\\c\n<&>/\x1f\x7f é" },
		},
		"a model of 64 code points": {
			in(t, validRequest, `"model":"test-model"`, `"model":"`+strings.Repeat("🧪", 64)+`"`),
			func(x Terms) bool { return x.Plan[0].Model == strings.Repeat("🧪", 64) },
		},
		"a specUri of 200 code points": {
			in(t, validRequest, `"specUri":"https://example.org/specs/signer-network-test.md"`, `"specUri":"`+strings.Repeat("é", 200)+`"`),
			func(x Terms) bool { return x.SpecURI == strings.Repeat("é", 200) },
		},
		"a lab of 80 characters": {
			in(t, validRequest, `"lab":"lab-signer-test.probono.eth"`, `"lab":"`+strings.Repeat("a", 76)+`.eth"`),
			func(x Terms) bool { return len(x.Lab) == 80 },
		},
		"four plan lines": {
			withPlan("80000", line("2", "10000")+","+line("2", "10000")+","+line("2", "10000")+","+line("2", "10000")),
			func(x Terms) bool { return len(x.Plan) == 4 },
		},
		// Over int64: only big integers add this up.
		"a unit price over int64": {
			withPlan("9999999999999999999", line("1", "9999999999999999999")),
			func(x Terms) bool { return x.Budget == "9999999999999999999" },
		},
		"a sum over int64": {
			withPlan("9999999999999999998", line("2", "4999999999999999999")),
			func(x Terms) bool { return x.Plan[0].UnitPrice == "4999999999999999999" },
		},
		"calls of 2^53-1": {
			withPlan("9007199254740991", line("9007199254740991", "1")),
			func(x Terms) bool { return x.Plan[0].Calls == defs.MaxInteger },
		},
		"a free plan": {
			withPlan("0", line("1", "0")),
			func(x Terms) bool { return x.Budget == "0" },
		},
		"1024 bytes": {
			sizedRequest(t, defs.MaxMessageBytes),
			func(x Terms) bool { return x.GrantID == validTerms.GrantID },
		},
	}
	for name, test := range tests {
		terms, err := ParseRequest([]byte(test.payload))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if !test.check(terms) {
			t.Errorf("%s: terms = %+v", name, terms)
		}
	}
}

// Messages that hold a valid request in another layout: each is refused,
// whatever the reason given.
func TestParseRequestRefusesAnotherLayout(t *testing.T) {
	tests := map[string]string{
		"whitespace":                  in(t, validRequest, `,"budget"`, `, "budget"`),
		"a newline before the end":    in(t, validRequest, `"v":1}`, "\"v\":1\n}"),
		"a trailing newline":          validRequest + "\n",
		"a leading space":             " " + validRequest,
		"two messages":                validRequest + validRequest,
		"keys out of order":           in(t, validRequest, `"account":"0.0.11728969","budget":"20000"`, `"budget":"20000","account":"0.0.11728969"`),
		"plan keys out of order":      in(t, validRequest, `"calls":2,"model":"test-model"`, `"model":"test-model","calls":2`),
		"a duplicate key":             in(t, validRequest, `"budget":"20000"`, `"budget":"20001","budget":"20000"`),
		"a duplicate key in the plan": in(t, validRequest, `"calls":2,`, `"calls":3,"calls":2,`),
		"a key in another case":       in(t, validRequest, `"specUri"`, `"specURI"`),
		"an escaped letter":           in(t, validRequest, `"title":"Policy`, `"title":"\`+`u0050olicy`),
		"an escaped slash":            in(t, validRequest, `https://example.org`, `https:\/\/example.org`),
		"an upper-case escape":        in(t, validRequest, `"title":"Policy`, `"title":"\u001FPolicy`),
		"an escaped non-ASCII letter": in(t, validRequest, `"title":"Policy`, `"title":"\`+`u00e9Policy`),
		"a surrogate pair":            in(t, validRequest, `"title":"Policy`, `"title":"\`+`ud83e\`+`uddeaPolicy`),
		"a lone surrogate":            in(t, validRequest, `"title":"Policy`, `"title":"\ud83ePolicy`),
	}
	for name, payload := range tests {
		if terms, err := ParseRequest([]byte(payload)); err == nil {
			t.Errorf("%s: accepted as %+v", name, terms)
		}
	}
}

// Messages that break the schema or a rule. Each is refused for that, not
// only for its layout: all but the one fault is canonical.
func TestParseRequestRefuses(t *testing.T) {
	plan := `"plan":[{"calls":2,"model":"test-model","provider":"node-1.probono.eth","unitPrice":"10000"}]`
	line := `{"calls":2,"model":"test-model","provider":"node-1.probono.eth","unitPrice":"10000"}`
	replace := func(old, new string) string { return in(t, validRequest, old, new) }
	withBudget := func(budget, payload string) string {
		return in(t, payload, `"budget":"20000"`, `"budget":"`+budget+`"`)
	}
	tests := map[string]string{
		// Not a grant.request.
		"another type":        replace(`"type":"grant.request"`, `"type":"grant.result"`),
		"a type of v2":        replace(`"type":"grant.request"`, `"type":"grant.request.v2"`),
		"no type":             replace(`,"type":"grant.request"`, ``),
		"version 2":           replace(`"v":1}`, `"v":2}`),
		"version 1.0":         replace(`"v":1}`, `"v":1.0}`),
		"version 1e0":         replace(`"v":1}`, `"v":1e0}`),
		"version as text":     replace(`"v":1}`, `"v":"1"}`),
		"no version":          replace(`,"v":1}`, `}`),
		"an array":            `[` + validRequest + `]`,
		"null":                `null`,
		"a string":            `"grant.request"`,
		"not JSON":            `grant.request`,
		"nothing":             ``,
		"not UTF-8":           replace(`Policy`, "Pol\xffcy"),
		"over 1024 bytes":     sizedRequest(t, defs.MaxMessageBytes+1),
		"an unknown field":    replace(`"title"`, `"tags":"x","title"`),
		"a nested unknown":    replace(`"calls":2,`, `"calls":2,"maxTokens":1,`),
		"no account":          replace(`"account":"0.0.11728969",`, ``),
		"no model":            replace(`"model":"test-model",`, ``),
		"a null title":        replace(`"title":"Policy signer network test"`, `"title":null`),
		"a null plan line":    replace(plan, `"plan":[null]`),
		"a plan of an object": replace(plan, `"plan":`+line),
		// Integers.
		"calls 2.0":            replace(`"calls":2`, `"calls":2.0`),
		"calls 2e0":            replace(`"calls":2`, `"calls":2e0`),
		"calls as text":        replace(`"calls":2`, `"calls":"2"`),
		"zero calls":           withBudget("0", replace(`"calls":2`, `"calls":0`)),
		"negative calls":       withBudget("0", replace(`"calls":2`, `"calls":-2`)),
		"calls over 2^53-1":    withBudget("9007199254740992", in(t, replace(`"calls":2`, `"calls":9007199254740992`), `"unitPrice":"10000"`, `"unitPrice":"1"`)),
		"fundBy 1e3":           replace(`"fundBy":1796392307`, `"fundBy":1e3`),
		"fundBy 1796392307.0":  replace(`"fundBy":1796392307`, `"fundBy":1796392307.0`),
		"fundBy as text":       replace(`"fundBy":1796392307`, `"fundBy":"1796392307"`),
		"a negative fundBy":    replace(`"fundBy":1796392307`, `"fundBy":-1`),
		"fundBy with a zero":   replace(`"fundBy":1796392307`, `"fundBy":01796392307`),
		"a fractional spendBy": replace(`"spendBy":1796395907`, `"spendBy":1796395907.5`),
		"spendBy over 2^53-1":  replace(`"spendBy":1796395907`, `"spendBy":9007199254740992`),
		"spendBy of 17 digits": replace(`"spendBy":1796395907`, `"spendBy":10000000000000000`),
		// Amounts and the budget.
		"a budget one too high": withBudget("20001", validRequest),
		"a budget one too low":  withBudget("19999", validRequest),
		"a numeric budget":      replace(`"budget":"20000"`, `"budget":20000`),
		"a budget with a zero":  withBudget("020000", validRequest),
		"a budget of 20 digits": withBudget("10000000000000000000", replace(`"unitPrice":"10000"`, `"unitPrice":"5000000000000000000"`)),
		"a negative unit price": replace(`"unitPrice":"10000"`, `"unitPrice":"-10000"`),
		"a unit price in cents": replace(`"unitPrice":"10000"`, `"unitPrice":"10000.00"`),
		"an empty plan":         withBudget("0", replace(plan, `"plan":[]`)),
		"five plan lines":       withBudget("100000", replace(plan, `"plan":[`+strings.Repeat(line+",", 4)+line+`]`)),
		"fundBy after spendBy":  replace(`"fundBy":1796392307`, `"fundBy":1796395908`),
		// Strings.
		"an empty title":             replace(`"title":"Policy signer network test"`, `"title":""`),
		"a title of 81 研":            replace(`"title":"Policy signer network test"`, `"title":"`+strings.Repeat("研", 81)+`"`),
		"a title of 81 🧪":            replace(`"title":"Policy signer network test"`, `"title":"`+strings.Repeat("🧪", 81)+`"`),
		"an empty model":             replace(`"model":"test-model"`, `"model":""`),
		"a model of 65 🧪":            replace(`"model":"test-model"`, `"model":"`+strings.Repeat("🧪", 65)+`"`),
		"an empty specUri":           replace(`"specUri":"https://example.org/specs/signer-network-test.md"`, `"specUri":""`),
		"a specUri of 201 é":         replace(`"specUri":"https://example.org/specs/signer-network-test.md"`, `"specUri":"`+strings.Repeat("é", 201)+`"`),
		"an upper-case hash":         replace(`"specHash":"cccc`, `"specHash":"CCCC`),
		"a short hash":               replace(`"specHash":"cccc`, `"specHash":"ccc`),
		"a lab in capitals":          replace(`"lab":"lab-signer-test.probono.eth"`, `"lab":"Lab-signer-test.probono.eth"`),
		"a lab not on ENS":           replace(`"lab":"lab-signer-test.probono.eth"`, `"lab":"lab-signer-test.probono.org"`),
		"a lab of 81 characters":     replace(`"lab":"lab-signer-test.probono.eth"`, `"lab":"`+strings.Repeat("a", 77)+`.eth"`),
		"a provider not on ENS":      replace(`"provider":"node-1.probono.eth"`, `"provider":"node-1.probono.com"`),
		"a short grant ID":           replace(`"grantId":"grant-bf5599b2d4d33f01"`, `"grantId":"abc"`),
		"a grant ID in capitals":     replace(`"grantId":"grant-bf5599b2d4d33f01"`, `"grantId":"Grant-bf5599b2d4d33f01"`),
		"a grant ID of 41":           replace(`"grantId":"grant-bf5599b2d4d33f01"`, `"grantId":"`+strings.Repeat("g", 41)+`"`),
		"account 0.0.0":              replace(`"account":"0.0.11728969"`, `"account":"0.0.0"`),
		"an account with a zero":     replace(`"account":"0.0.11728969"`, `"account":"0.0.011728969"`),
		"an account elsewhere":       replace(`"account":"0.0.11728969"`, `"account":"0.1.11728969"`),
		"an account with a checksum": replace(`"account":"0.0.11728969"`, `"account":"0.0.11728969-abcde"`),
	}
	for name, payload := range tests {
		switch terms, err := ParseRequest([]byte(payload)); {
		case err == nil:
			t.Errorf("%s: accepted as %+v", name, terms)
		case errors.Is(err, errNotCanonical):
			t.Errorf("%s: refused only for its layout", name)
		}
	}
}

func TestParseRequestNamesTheFault(t *testing.T) {
	tests := map[string]string{
		"over 1024 bytes": sizedRequest(t, defs.MaxMessageBytes+1),
		"not UTF-8":       in(t, validRequest, `Policy`, "Pol\xffcy"),
		"budget is not the sum of calls × unitPrice": in(t, validRequest, `"budget":"20000"`, `"budget":"20001"`),
		"fundBy is after spendBy":                    in(t, validRequest, `"fundBy":1796392307`, `"fundBy":1796395908`),
		"title is empty or over 80 characters":       in(t, validRequest, `"title":"Policy signer network test"`, `"title":"`+strings.Repeat("研", 81)+`"`),
		"not canonical JSON":                         in(t, validRequest, `,"budget"`, `, "budget"`),
	}
	for want, payload := range tests {
		if _, err := ParseRequest([]byte(payload)); err == nil || err.Error() != want {
			t.Errorf("%s: %v", want, err)
		}
	}
}

func TestParseNoticeAccepts(t *testing.T) {
	refund := `{"amount":"10000","to":"0.0.11728963","txId":"0.0.11700642-1796395908-000000001"}`
	tests := map[string]struct {
		payload string
		want    NoticeFields
	}{
		"a result":           {validResult, NoticeFields{Type: Result, GrantID: "grant-bf5599b2d4d33f01"}},
		"a closed":           {validClosed, NoticeFields{Type: Closed, GrantID: "grant-bf5599b2d4d33f01"}},
		"no refunds":         {in(t, validClosed, `[`+refund+`]`, `[]`), NoticeFields{Type: Closed, GrantID: "grant-bf5599b2d4d33f01"}},
		"two refunds":        {in(t, validClosed, refund, refund+","+refund), NoticeFields{Type: Closed, GrantID: "grant-bf5599b2d4d33f01"}},
		"a resultUri of 200": {in(t, validResult, `"resultUri":"https://example.org/results/signer-network-test.json"`, `"resultUri":"`+strings.Repeat("🧪", 200)+`"`), NoticeFields{Type: Result, GrantID: "grant-bf5599b2d4d33f01"}},
		"spent over int64":   {in(t, validClosed, `"spent":"10000"`, `"spent":"9999999999999999999"`), NoticeFields{Type: Closed, GrantID: "grant-bf5599b2d4d33f01"}},
		"another grant's ID": {in(t, validResult, `grant-bf5599b2d4d33f01`, `cafe`), NoticeFields{Type: Result, GrantID: "cafe"}},
	}
	for name, test := range tests {
		fields, err := ParseNotice([]byte(test.payload))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if fields != test.want {
			t.Errorf("%s: fields = %+v, want %+v", name, fields, test.want)
		}
	}
}

func TestParseNoticeRefusesAnotherLayout(t *testing.T) {
	tests := map[string]string{
		"whitespace in a result":   in(t, validResult, `,"resultHash"`, `, "resultHash"`),
		"whitespace in a closed":   in(t, validClosed, `"refunds":[`, `"refunds": [`),
		"a trailing newline":       validClosed + "\n",
		"two notices":              validResult + validClosed,
		"result keys out of order": in(t, validResult, `"type":"grant.result","v":1`, `"v":1,"type":"grant.result"`),
		"refund keys out of order": in(t, validClosed, `"amount":"10000","to":"0.0.11728963"`, `"to":"0.0.11728963","amount":"10000"`),
		"a duplicate key":          in(t, validClosed, `"spent":"10000"`, `"spent":"0","spent":"10000"`),
		"a duplicate refund key":   in(t, validClosed, `"amount":"10000"`, `"amount":"1","amount":"10000"`),
		"a key in another case":    in(t, validResult, `"resultUri"`, `"resultURI"`),
		"an escaped slash":         in(t, validResult, `https://`, `https:\/\/`),
	}
	for name, payload := range tests {
		if fields, err := ParseNotice([]byte(payload)); err == nil {
			t.Errorf("%s: accepted as %+v", name, fields)
		}
	}
}

func TestParseNoticeRefuses(t *testing.T) {
	result := func(old, new string) string { return in(t, validResult, old, new) }
	closed := func(old, new string) string { return in(t, validClosed, old, new) }
	refund := `{"amount":"10000","to":"0.0.11728963","txId":"0.0.11700642-1796395908-000000001"}`
	tests := map[string]string{
		"a request":             validRequest,
		"another type":          result(`"type":"grant.result"`, `"type":"grant.results"`),
		"no type":               result(`,"type":"grant.result"`, ``),
		"version 2":             result(`"v":1}`, `"v":2}`),
		"version 1.0":           closed(`"v":1}`, `"v":1.0}`),
		"version as text":       closed(`"v":1}`, `"v":"1"}`),
		"no grant ID":           result(`"grantId":"grant-bf5599b2d4d33f01",`, ``),
		"a short grant ID":      closed(`"grantId":"grant-bf5599b2d4d33f01"`, `"grantId":"abc"`),
		"an array":              `[` + validResult + `]`,
		"null":                  `null`,
		"not JSON":              `grant.closed`,
		"not UTF-8":             result(`results`, "result\xff"),
		"over 1024 bytes":       closed(refund, strings.Repeat(refund+",", 12)+refund),
		"an unknown field":      result(`"type"`, `"size":12,"type"`),
		"a closed field":        result(`"resultHash"`, `"refunds":[],"resultHash"`),
		"no result hash":        result(`"resultHash":"e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5",`, ``),
		"a prefixed hash":       result(`"resultHash":"e5e5`, `"resultHash":"0xe5`),
		"an upper-case hash":    result(`"resultHash":"e5e5`, `"resultHash":"E5E5`),
		"an empty resultUri":    result(`"resultUri":"https://example.org/results/signer-network-test.json"`, `"resultUri":""`),
		"a resultUri of 201":    result(`"resultUri":"https://example.org/results/signer-network-test.json"`, `"resultUri":"`+strings.Repeat("🧪", 201)+`"`),
		"a result field":        closed(`"spent"`, `"resultUri":"x","spent"`),
		"no refunds":            closed(`"refunds":[`+refund+`],`, ``),
		"null refunds":          closed(`[`+refund+`]`, `null`),
		"refunds of an object":  closed(`[`+refund+`]`, refund),
		"a null refund":         closed(refund, `null`),
		"no spent":              closed(`,"spent":"10000"`, ``),
		"a numeric spent":       closed(`"spent":"10000"`, `"spent":10000`),
		"spent with a zero":     closed(`"spent":"10000"`, `"spent":"010000"`),
		"spent of 20 digits":    closed(`"spent":"10000"`, `"spent":"10000000000000000000"`),
		"a refund without txId": closed(`,"txId":"0.0.11700642-1796395908-000000001"`, ``),
		"a refund to 0.0.0":     closed(`"to":"0.0.11728963"`, `"to":"0.0.0"`),
		"a numeric refund":      closed(`"amount":"10000"`, `"amount":10000`),
		"a nested unknown":      closed(`"to":"0.0.11728963"`, `"note":"x","to":"0.0.11728963"`),
		"an SDK refund txId":    closed(`0.0.11700642-1796395908-000000001`, `0.0.11700642@1796395908.000000001`),
		"short refund nanos":    closed(`-000000001"`, `-00000001"`),
	}
	for name, payload := range tests {
		switch fields, err := ParseNotice([]byte(payload)); {
		case err == nil:
			t.Errorf("%s: accepted as %+v", name, fields)
		case errors.Is(err, errNotCanonical):
			t.Errorf("%s: refused only for its layout", name)
		}
	}
}

func TestNoticeFrom(t *testing.T) {
	m := mirror.Message{Sequence: 7, Consensus: 1796395910123456789, Payer: "0.0.11700642", Payload: []byte(validClosed)}
	got, err := NoticeFrom("0.0.11726411", m)
	if err != nil {
		t.Fatal(err)
	}
	want := Notice{
		Topic:        "0.0.11726411",
		Sequence:     7,
		Consensus:    1796395910123456789,
		PostedBy:     "0.0.11700642",
		NoticeFields: NoticeFields{Type: Closed, GrantID: "grant-bf5599b2d4d33f01"},
		Message:      []byte(validClosed),
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("NoticeFrom = %+v, want %+v", got, want)
	}

	m.Payload = []byte(validRequest)
	if _, err := NoticeFrom("0.0.11726411", m); err == nil {
		t.Error("a grant.request was read as a notice")
	}
}

func TestParseCreationMemo(t *testing.T) {
	grantID, lab, ok := ParseCreationMemo("probono:grant:grant-bf5599b2d4d33f01 lab:0.0.11728963")
	if !ok || grantID != "grant-bf5599b2d4d33f01" || lab != "0.0.11728963" {
		t.Errorf("testnet memo: %q, %q, %v", grantID, lab, ok)
	}
	for _, memo := range []string{
		"",
		"probono:grant:grant-bf5599b2d4d33f01",
		"probono:grant:grant-bf5599b2d4d33f01 lab:",
		"probono:grant: lab:0.0.11728963",
		"probono:grant:grant-bf5599b2d4d33f01  lab:0.0.11728963",
		"probono:grant:grant-bf5599b2d4d33f01 lab:0.0.11728963 ",
		"probono:grant:grant-bf5599b2d4d33f01 lab:0.0.11728963\n",
		" probono:grant:grant-bf5599b2d4d33f01 lab:0.0.11728963",
		"probono:grant:grant-bf5599b2d4d33f01 lab:0.0.11728963 lab:0.0.1",
		"probono:grants:grant-bf5599b2d4d33f01 lab:0.0.11728963",
		"probono:grant:grant-bf5599b2d4d33f01 labs:0.0.11728963",
		"probono:grant:Grant-bf5599b2d4d33f01 lab:0.0.11728963",
		"probono:grant:abc lab:0.0.11728963",
		"probono:grant:" + strings.Repeat("g", 41) + " lab:0.0.11728963",
		"probono:grant:grant\nbf5599b2d4d33f01 lab:0.0.11728963",
		"probono:grant:grant-bf5599b2d4d33f01 lab:0.0.0",
		"probono:grant:grant-bf5599b2d4d33f01 lab:0.0.011728963",
		"probono:grant:grant-bf5599b2d4d33f01 lab:1.0.11728963",
		"probono:grant:grant-bf5599b2d4d33f01 lab:lab-signer-test.probono.eth",
	} {
		if grantID, lab, ok := ParseCreationMemo(memo); ok || grantID != "" || lab != "" {
			t.Errorf("%q was read as %q, %q", memo, grantID, lab)
		}
	}
}

// operator and testnetOrigin are what the testnet showed on 2026-12-05 about
// the account of validRequest: the policy signer's operator created it.
const operator = "0.0.11700642"

var testnetOrigin = mirror.Origin{
	Account:      "0.0.11728969",
	Memo:         "probono:grant:grant-bf5599b2d4d33f01",
	Created:      1796390506253854104,
	CreationTxID: "0.0.11700642-1796390501-487525582",
	Creator:      "0.0.11700642",
	CreationMemo: "probono:grant:grant-bf5599b2d4d33f01 lab:0.0.11728963",
}

func TestCheck(t *testing.T) {
	const lab = "0.0.11728963"
	if reason := Check(validTerms, lab, testnetOrigin, operator); reason != "" {
		t.Fatalf("the testnet grant was refused: %s", reason)
	}

	tests := map[string]struct {
		payer    string
		operator string
		change   func(*mirror.Origin)
		want     string
	}{
		"no creation transaction": {lab, operator, func(o *mirror.Origin) {
			o.CreationTxID, o.Creator, o.CreationMemo = "", "", ""
		}, NotCreatedByOperator},
		"created before the Mirror Node's history": {lab, operator, func(o *mirror.Origin) {
			o.Created, o.CreationTxID, o.Creator, o.CreationMemo = 0, "", "", ""
		}, NotCreatedByOperator},
		"created by another account": {lab, operator, func(o *mirror.Origin) {
			o.CreationTxID, o.Creator = "0.0.11728963-1796390501-487525582", "0.0.11728963"
		}, NotCreatedByOperator},
		"another operator": {lab, "0.0.11700643", func(*mirror.Origin) {}, NotCreatedByOperator},
		"the origin of another account": {lab, operator, func(o *mirror.Origin) {
			o.Account = "0.0.11728979"
		}, NotCreatedByOperator},
		// Who created the account comes first: a lab cannot make its own
		// account pass by giving it the right memos.
		"another creator and every memo wrong": {"0.0.5", operator, func(o *mirror.Origin) {
			o.Creator, o.CreationMemo, o.Memo = "0.0.11728963", "", ""
		}, NotCreatedByOperator},
		"no creation memo": {lab, operator, func(o *mirror.Origin) {
			o.CreationMemo = ""
		}, CreationMemoMismatch},
		"a creation memo for another grant": {lab, operator, func(o *mirror.Origin) {
			o.CreationMemo = "probono:grant:grant-618cd77275eef0b0 lab:0.0.11728963"
		}, CreationMemoMismatch},
		"a creation memo without a lab": {lab, operator, func(o *mirror.Origin) {
			o.CreationMemo = "probono:grant:grant-bf5599b2d4d33f01"
		}, CreationMemoMismatch},
		"a creation memo naming an ENS lab": {lab, operator, func(o *mirror.Origin) {
			o.CreationMemo = "probono:grant:grant-bf5599b2d4d33f01 lab:lab-signer-test.probono.eth"
		}, CreationMemoMismatch},
		"a creation memo and payer both wrong": {"0.0.5", operator, func(o *mirror.Origin) {
			o.CreationMemo = "probono:grant:grant-618cd77275eef0b0 lab:0.0.11728963"
		}, CreationMemoMismatch},
		"an account memo for another grant": {lab, operator, func(o *mirror.Origin) {
			o.Memo = "probono:grant:grant-618cd77275eef0b0"
		}, AccountMemoMismatch},
		"no account memo": {lab, operator, func(o *mirror.Origin) {
			o.Memo = ""
		}, AccountMemoMismatch},
		"the creation memo as the account memo": {lab, operator, func(o *mirror.Origin) {
			o.Memo = o.CreationMemo
		}, AccountMemoMismatch},
		"an account memo and payer both wrong": {"0.0.5", operator, func(o *mirror.Origin) {
			o.Memo = "probono:grant:other"
		}, AccountMemoMismatch},
		"posted by the operator":    {operator, operator, func(*mirror.Origin) {}, NotFromLab},
		"posted by another account": {"0.0.11728964", operator, func(*mirror.Origin) {}, NotFromLab},
		"opened for another lab": {lab, operator, func(o *mirror.Origin) {
			o.CreationMemo = "probono:grant:grant-bf5599b2d4d33f01 lab:0.0.11728964"
		}, NotFromLab},
	}
	for name, test := range tests {
		origin := testnetOrigin
		test.change(&origin)
		if got := Check(validTerms, test.payer, origin, test.operator); got != test.want {
			t.Errorf("%s: Check = %q, want %q", name, got, test.want)
		}
	}
}

// The second testnet grant has its own account; the first one's origin says
// nothing for it.
func TestCheckTheSecondTestnetGrant(t *testing.T) {
	terms, err := ParseRequest([]byte(secondRequest))
	if err != nil {
		t.Fatal(err)
	}
	if got := Check(terms, "0.0.11728963", testnetOrigin, operator); got != NotCreatedByOperator {
		t.Errorf("with the first account's origin: %q", got)
	}
	origin := mirror.Origin{
		Account:      "0.0.11728979",
		Memo:         AccountMemo("grant-618cd77275eef0b0"),
		Created:      1796390516179154232,
		CreationTxID: "0.0.11700642-1796390511-532265363",
		Creator:      operator,
		CreationMemo: "probono:grant:grant-618cd77275eef0b0 lab:0.0.11728963",
	}
	if got := Check(terms, "0.0.11728963", origin, operator); got != "" {
		t.Errorf("with its own origin: %q", got)
	}
}
