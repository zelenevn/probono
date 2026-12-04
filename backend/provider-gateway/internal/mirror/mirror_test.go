package mirror

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	testID     = "0.0.7162784@1796331804.474896944"
	testPath   = "/api/v1/transactions/0.0.7162784-1796331804-474896944"
	testDashed = "0.0.7162784-1796331804-474896944"
	testPayee  = "0.0.11718303"
	testToken  = "0.0.429274"
	notFound   = `{"_status":{"messages":[{"message":"Not found"}]}}`
)

var (
	hbarWant  = Expect{TransactionID: testID, PayTo: testPayee, Asset: "0.0.0", Amount: "1000000"}
	tokenWant = Expect{TransactionID: testID, PayTo: testPayee, Asset: testToken, Amount: "10000"}
)

// txEntry renders one transaction entry; transfers and tokenTransfers are
// raw JSON arrays.
func txEntry(id, result string, nonce int, scheduled bool, transfers, tokenTransfers string) string {
	sched := "false"
	if scheduled {
		sched = "true"
	}
	return `{"transaction_id":"` + id + `","result":"` + result + `","name":"CRYPTOTRANSFER",` +
		`"consensus_timestamp":"1796331805.123456789","nonce":` + strconv.Itoa(nonce) +
		`,"scheduled":` + sched + `,"transfers":` + transfers + `,"token_transfers":` + tokenTransfers + `}`
}

func txBody(entries ...string) string {
	return `{"transactions":[` + strings.Join(entries, ",") + `]}`
}

const (
	hbarTransfers = `[{"account":"0.0.3","amount":5000},{"account":"0.0.11718303","amount":1000000},` +
		`{"account":"0.0.11700642","amount":-1000000},{"account":"0.0.7162784","amount":-5000}]`
	tokenTransfers = `[{"token_id":"0.0.429274","account":"0.0.11718303","amount":10000},` +
		`{"token_id":"0.0.429274","account":"0.0.11700642","amount":-10000}]`
	feeOnly = `[{"account":"0.0.3","amount":5000},{"account":"0.0.7162784","amount":-5000}]`
)

var (
	hbarOK  = txBody(txEntry(testDashed, "SUCCESS", 0, false, hbarTransfers, `[]`))
	tokenOK = txBody(txEntry(testDashed, "SUCCESS", 0, false, feeOnly, tokenTransfers))
)

type response struct {
	status int
	body   string
}

// fakeMirror answers with the scripted responses in order and repeats the
// last one, recording the path of every request.
type fakeMirror struct {
	mu    sync.Mutex
	steps []response
	paths []string
}

func newMirror(t *testing.T, steps ...response) (*Client, *fakeMirror) {
	t.Helper()
	f := &fakeMirror{steps: steps}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.paths = append(f.paths, r.RequestURI)
		step := f.steps[min(len(f.paths), len(f.steps))-1]
		f.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(step.status)
		w.Write([]byte(step.body))
	}))
	t.Cleanup(srv.Close)
	c := New(srv.URL+"/", srv.Client())
	c.interval = time.Millisecond
	return c, f
}

func (f *fakeMirror) requests() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.paths...)
}

func confirm(t *testing.T, c *Client, want Expect) error {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	return c.Confirm(ctx, want)
}

func TestConfirmSucceeds(t *testing.T) {
	tests := []struct {
		name     string
		want     Expect
		steps    []response
		requests int
	}{
		{"hbar", hbarWant, []response{{200, hbarOK}}, 1},
		{"token", tokenWant, []response{{200, tokenOK}}, 1},
		{"404 then success", hbarWant, []response{{404, notFound}, {404, notFound}, {200, hbarOK}}, 3},
		{"500 then success", hbarWant, []response{{500, "oops"}, {200, hbarOK}}, 2},
		{"429 then success", hbarWant, []response{{429, ""}, {200, hbarOK}}, 2},
		{"non-JSON then success", hbarWant, []response{{200, "<html>busy</html>"}, {200, hbarOK}}, 2},
		{"empty list then success", hbarWant, []response{{200, `{"transactions":[]}`}, {200, hbarOK}}, 2},
		{"float amount then success", hbarWant, []response{
			{200, txBody(txEntry(testDashed, "SUCCESS", 0, false, `[{"account":"0.0.11718303","amount":1000000.5}]`, `[]`))},
			{200, hbarOK},
		}, 2},
		{"no parent then success", hbarWant, []response{
			{200, txBody(txEntry(testDashed, "SUCCESS", 1, false, hbarTransfers, `[]`))},
			{200, hbarOK},
		}, 2},
		{"payee credited in several entries", hbarWant, []response{{200, txBody(txEntry(testDashed, "SUCCESS", 0, false,
			`[{"account":"0.0.11718303","amount":600000},{"account":"0.0.11718303","amount":400000},{"account":"0.0.11700642","amount":-1000000}]`, `[]`))}}, 1},
		{"child entry ignored", hbarWant, []response{{200, txBody(
			txEntry(testDashed, "SUCCESS", 0, false, hbarTransfers, `[]`),
			txEntry(testDashed, "SUCCESS", 1, false, `[{"account":"0.0.11718303","amount":5}]`, `[]`),
		)}}, 1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c, f := newMirror(t, tt.steps...)
			if err := confirm(t, c, tt.want); err != nil {
				t.Fatalf("Confirm: %v", err)
			}
			if got := f.requests(); len(got) != tt.requests {
				t.Errorf("requests = %d, want %d", len(got), tt.requests)
			}
		})
	}
}

func TestConfirmPath(t *testing.T) {
	tests := []struct {
		id, path string
	}{
		{testID, testPath},
		{"0.0.7@1796331804.5", "/api/v1/transactions/0.0.7-1796331804-000000005"},
		{"0.0.7@1796331804.000000005", "/api/v1/transactions/0.0.7-1796331804-000000005"},
		{"0.0.7@1796331804.0", "/api/v1/transactions/0.0.7-1796331804-000000000"},
		{"0.0.7@1796331804.12", "/api/v1/transactions/0.0.7-1796331804-000000012"},
		{"1.2.3@4.999999999", "/api/v1/transactions/1.2.3-4-999999999"},
	}
	for _, tt := range tests {
		t.Run(tt.id, func(t *testing.T) {
			c, f := newMirror(t, response{404, notFound})
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			want := hbarWant
			want.TransactionID = tt.id
			// Stop at the first request instead of after a fixed time, which a
			// loaded machine may not meet.
			go func() {
				for ctx.Err() == nil && len(f.requests()) == 0 {
					time.Sleep(time.Millisecond)
				}
				cancel()
			}()
			c.Confirm(ctx, want)
			got := f.requests()
			if len(got) == 0 || got[0] != tt.path {
				t.Errorf("requests = %q, want %q", got, tt.path)
			}
		})
	}
}

func TestConfirmBaseURLWithoutSlash(t *testing.T) {
	c, f := newMirror(t, response{200, hbarOK})
	c.baseURL = strings.TrimSuffix(c.baseURL, "/")
	if err := confirm(t, c, hbarWant); err != nil {
		t.Fatal(err)
	}
	if got := f.requests(); len(got) != 1 || got[0] != testPath {
		t.Errorf("requests = %q", got)
	}
}

func TestConfirmRefusesBeforeRequest(t *testing.T) {
	tests := []struct {
		name string
		edit func(*Expect)
	}{
		{"empty ID", func(e *Expect) { e.TransactionID = "" }},
		{"dashed ID", func(e *Expect) { e.TransactionID = testDashed }},
		{"no nanos", func(e *Expect) { e.TransactionID = "0.0.7@1796331804" }},
		{"empty nanos", func(e *Expect) { e.TransactionID = "0.0.7@1796331804." }},
		{"ten-digit nanos", func(e *Expect) { e.TransactionID = "0.0.7@1796331804.1234567890" }},
		{"two parts account", func(e *Expect) { e.TransactionID = "0.7@1796331804.5" }},
		{"four parts account", func(e *Expect) { e.TransactionID = "0.0.0.7@1796331804.5" }},
		{"extra @", func(e *Expect) { e.TransactionID = "0.0.7@@1796331804.5" }},
		{"second @", func(e *Expect) { e.TransactionID = "0.0.7@1796331804.5@1" }},
		{"path traversal", func(e *Expect) { e.TransactionID = "0.0.7@1796331804.5/../../x" }},
		{"slash", func(e *Expect) { e.TransactionID = "0.0.7/@1796331804.5" }},
		{"query", func(e *Expect) { e.TransactionID = "0.0.7@1796331804.5?limit=1" }},
		{"fragment", func(e *Expect) { e.TransactionID = "0.0.7@1796331804.5#x" }},
		{"leading space", func(e *Expect) { e.TransactionID = " " + testID }},
		{"trailing newline", func(e *Expect) { e.TransactionID = testID + "\n" }},
		{"scheduled suffix", func(e *Expect) { e.TransactionID = testID + "?scheduled" }},
		{"negative", func(e *Expect) { e.TransactionID = "-0.0.7@1796331804.5" }},
		{"non-ASCII digit", func(e *Expect) { e.TransactionID = "0.0.٧@1796331804.5" }},
		{"leading zero account", func(e *Expect) { e.TransactionID = "0.0.07@1796331804.5" }},
		{"leading zero seconds", func(e *Expect) { e.TransactionID = "0.0.7@01796331804.5" }},
		{"account out of range", func(e *Expect) { e.TransactionID = "0.0.99999999999999999999@1796331804.5" }},
		{"empty payee", func(e *Expect) { e.PayTo = "" }},
		{"malformed payee", func(e *Expect) { e.PayTo = "0.0.x" }},
		{"payee with leading zero", func(e *Expect) { e.PayTo = "0.0.011718303" }},
		{"payee with alias", func(e *Expect) { e.PayTo = "0.0.11718303-abcde" }},
		{"empty asset", func(e *Expect) { e.Asset = "" }},
		{"asset named HBAR", func(e *Expect) { e.Asset = "HBAR" }},
		{"empty amount", func(e *Expect) { e.Amount = "" }},
		{"zero amount", func(e *Expect) { e.Amount = "0" }},
		{"negative amount", func(e *Expect) { e.Amount = "-1" }},
		{"plus amount", func(e *Expect) { e.Amount = "+1" }},
		{"decimal amount", func(e *Expect) { e.Amount = "1.5" }},
		{"exponent amount", func(e *Expect) { e.Amount = "1e6" }},
		{"amount out of range", func(e *Expect) { e.Amount = "9223372036854775808" }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c, f := newMirror(t, response{200, hbarOK})
			want := hbarWant
			tt.edit(&want)
			err := confirm(t, c, want)
			if !errors.Is(err, ErrInvalidExpect) {
				t.Errorf("err = %v, want ErrInvalidExpect", err)
			}
			if got := f.requests(); len(got) != 0 {
				t.Errorf("made %d requests", len(got))
			}
		})
	}
}

func TestConfirmFinal(t *testing.T) {
	otherID := "0.0.7162784-1796331804-474896945"
	tests := []struct {
		name    string
		want    Expect
		body    string
		wantErr error
		inMsg   string
	}{
		{"failed result", hbarWant,
			txBody(txEntry(testDashed, "INSUFFICIENT_PAYER_BALANCE", 0, false, feeOnly, `[]`)),
			ErrFailed, "INSUFFICIENT_PAYER_BALANCE"},
		{"odd result code is not echoed", hbarWant,
			txBody(txEntry(testDashed, "<script>x</script>", 0, false, feeOnly, `[]`)),
			ErrFailed, "(unrecognised)"},
		{"wrong transaction ID", hbarWant,
			txBody(txEntry(otherID, "SUCCESS", 0, false, hbarTransfers, `[]`)),
			ErrMismatch, "another transaction ID"},
		{"expected @ form returned", hbarWant,
			txBody(txEntry(testID, "SUCCESS", 0, false, hbarTransfers, `[]`)),
			ErrMismatch, "another transaction ID"},
		{"payee missing", hbarWant,
			txBody(txEntry(testDashed, "SUCCESS", 0, false, feeOnly, `[]`)),
			ErrMismatch, "credits the payee 0"},
		{"amount one less", hbarWant,
			txBody(txEntry(testDashed, "SUCCESS", 0, false, `[{"account":"0.0.11718303","amount":999999},{"account":"0.0.11700642","amount":-999999}]`, `[]`)),
			ErrMismatch, "credits the payee 999999"},
		{"amount one more", hbarWant,
			txBody(txEntry(testDashed, "SUCCESS", 0, false, `[{"account":"0.0.11718303","amount":1000001},{"account":"0.0.11700642","amount":-1000001}]`, `[]`)),
			ErrMismatch, "credits the payee 1000001"},
		{"payee is also fee payer", hbarWant,
			txBody(txEntry(testDashed, "SUCCESS", 0, false, `[{"account":"0.0.11718303","amount":995000},{"account":"0.0.3","amount":5000},{"account":"0.0.11700642","amount":-1000000}]`, `[]`)),
			ErrMismatch, "credits the payee 995000"},
		{"token amount one less", tokenWant,
			txBody(txEntry(testDashed, "SUCCESS", 0, false, feeOnly, `[{"token_id":"0.0.429274","account":"0.0.11718303","amount":9999}]`)),
			ErrMismatch, "credits the payee 9999"},
		{"wrong token", tokenWant,
			txBody(txEntry(testDashed, "SUCCESS", 0, false, feeOnly, `[{"token_id":"0.0.429275","account":"0.0.11718303","amount":10000}]`)),
			ErrMismatch, "credits the payee 0"},
		{"token paid but HBAR expected", Expect{TransactionID: testID, PayTo: testPayee, Asset: "0.0.0", Amount: "10000"},
			tokenOK, ErrMismatch, "credits the payee 0"},
		{"HBAR paid but token expected", Expect{TransactionID: testID, PayTo: testPayee, Asset: testToken, Amount: "1000000"},
			hbarOK, ErrMismatch, "credits the payee 0"},
		{"child matches, parent does not", hbarWant, txBody(
			txEntry(testDashed, "SUCCESS", 0, false, feeOnly, `[]`),
			txEntry(testDashed, "SUCCESS", 1, false, hbarTransfers, `[]`),
		), ErrMismatch, "credits the payee 0"},
		{"scheduled twin matches, parent does not", hbarWant, txBody(
			txEntry(testDashed, "SUCCESS", 0, true, hbarTransfers, `[]`),
			txEntry(testDashed, "SUCCESS", 0, false, feeOnly, `[]`),
		), ErrMismatch, "credits the payee 0"},
		{"child succeeds, parent failed", hbarWant, txBody(
			txEntry(testDashed, "SUCCESS", 1, false, hbarTransfers, `[]`),
			txEntry(testDashed, "INVALID_SIGNATURE", 0, false, feeOnly, `[]`),
		), ErrFailed, "INVALID_SIGNATURE"},
		{"credit overflows", hbarWant,
			txBody(txEntry(testDashed, "SUCCESS", 0, false, `[{"account":"0.0.11718303","amount":9223372036854775807},{"account":"0.0.11718303","amount":1}]`, `[]`)),
			ErrMismatch, "overflows"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c, f := newMirror(t, response{200, tt.body})
			err := confirm(t, c, tt.want)
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("err = %v, want %v", err, tt.wantErr)
			}
			if errors.Is(err, ErrNotConfirmed) {
				t.Errorf("final error also wraps ErrNotConfirmed: %v", err)
			}
			if !strings.Contains(err.Error(), tt.inMsg) {
				t.Errorf("err = %q, want it to contain %q", err, tt.inMsg)
			}
			if got := f.requests(); len(got) != 1 {
				t.Errorf("requests = %d, want 1", len(got))
			}
		})
	}
}

func TestConfirmDeadline(t *testing.T) {
	tests := []struct {
		name     string
		step     response
		lastSeen string
	}{
		{"never appears", response{404, notFound}, "HTTP 404"},
		{"server error", response{503, "secret upstream detail"}, "HTTP 503"},
		{"non-JSON", response{200, "secret upstream detail"}, "unexpected body"},
		{"only children", response{200, txBody(txEntry(testDashed, "SUCCESS", 1, false, hbarTransfers, `[]`))}, "no parent transaction"},
		{"two parents", response{200, txBody(
			txEntry(testDashed, "SUCCESS", 0, false, hbarTransfers, `[]`),
			txEntry(testDashed, "SUCCESS", 0, false, hbarTransfers, `[]`),
		)}, "several parent transactions"},
		{"only a duplicate record", response{200, txBody(txEntry(testDashed, "DUPLICATE_TRANSACTION", 0, false, feeOnly, `[]`))}, "no parent transaction"},
		{"no nonce field", response{200, `{"transactions":[{"transaction_id":"` + testDashed + `","result":"SUCCESS","scheduled":false,"transfers":` + hbarTransfers + `}]}`}, "no parent transaction"},
		{"too large", response{200, `{"transactions":[` + strings.Repeat(" ", maxBodyBytes) + `]}`}, "body too large"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// The deadline is long so that a loaded machine still gets two
			// polls in; in parallel the cases cost it only once.
			t.Parallel()
			c, f := newMirror(t, tt.step)
			ctx, cancel := context.WithTimeout(t.Context(), 1500*time.Millisecond)
			defer cancel()
			err := c.Confirm(ctx, hbarWant)
			if !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, ErrNotConfirmed) {
				t.Fatalf("err = %v, want DeadlineExceeded and ErrNotConfirmed", err)
			}
			if errors.Is(err, ErrMismatch) || errors.Is(err, ErrFailed) {
				t.Errorf("deadline reported as final: %v", err)
			}
			if !strings.Contains(err.Error(), tt.lastSeen) {
				t.Errorf("err = %q, want it to contain %q", err, tt.lastSeen)
			}
			if strings.Contains(err.Error(), "secret") {
				t.Errorf("err leaks the response body: %q", err)
			}
			if got := f.requests(); len(got) < 2 {
				t.Errorf("requests = %d, want polling", len(got))
			}
		})
	}
}

func TestConfirmTransportError(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	c := New(url, nil)
	c.interval = time.Millisecond
	ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	err := c.Confirm(ctx, hbarWant)
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "transport error") {
		t.Errorf("err = %v", err)
	}
}

func TestConfirmCanceled(t *testing.T) {
	c, f := newMirror(t, response{200, hbarOK})
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	err := c.Confirm(ctx, hbarWant)
	if !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "no response") {
		t.Errorf("err = %v", err)
	}
	if got := f.requests(); len(got) != 0 {
		t.Errorf("requests = %d, want 0", len(got))
	}
}

func TestConfirmIntervalDefault(t *testing.T) {
	if c := New("http://mirror.invalid", nil); c.interval != 500*time.Millisecond || c.hc == nil {
		t.Errorf("interval = %s, hc = %v", c.interval, c.hc)
	}
}

// A second submission of the same bytes leaves a DUPLICATE_TRANSACTION record
// under the same ID. It moved nothing and must not hide the real one.
func TestConfirmSkipsDuplicateRecords(t *testing.T) {
	c, _ := newMirror(t, response{200, txBody(
		txEntry(testDashed, "DUPLICATE_TRANSACTION", 0, false, feeOnly, `[]`),
		txEntry(testDashed, "SUCCESS", 0, false, hbarTransfers, `[]`),
	)})
	if err := confirm(t, c, hbarWant); err != nil {
		t.Errorf("Confirm: %v", err)
	}
}

// A staked payee is paid its pending reward in the same transaction.
func TestConfirmStakingReward(t *testing.T) {
	const withReward = `[{"account":"0.0.800","amount":-123},{"account":"0.0.11718303","amount":1000123},` +
		`{"account":"0.0.11700642","amount":-1000000}]`
	entry := func(rewards string) response {
		return response{200, `{"transactions":[{"transaction_id":"` + testDashed + `","result":"SUCCESS","nonce":0,"scheduled":false,` +
			`"transfers":` + withReward + `,"staking_reward_transfers":` + rewards + `}]}`}
	}
	tests := []struct {
		name    string
		rewards string
		ok      bool
	}{
		{"reward listed for the payee", `[{"account":"0.0.11718303","amount":123}]`, true},
		{"no reward listed", `[]`, false},
		{"reward listed for another account", `[{"account":"0.0.11700642","amount":123}]`, false},
		{"reward does not explain the difference", `[{"account":"0.0.11718303","amount":100}]`, false},
		{"negative reward", `[{"account":"0.0.11718303","amount":-123}]`, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c, _ := newMirror(t, entry(tt.rewards))
			err := confirm(t, c, hbarWant)
			if tt.ok && err != nil {
				t.Errorf("Confirm: %v", err)
			}
			if !tt.ok && !errors.Is(err, ErrMismatch) {
				t.Errorf("err = %v, want ErrMismatch", err)
			}
		})
	}
}

// The consensus time in txEntry is 1796331805.123456789.
func TestConfirmNotBefore(t *testing.T) {
	consensus := time.Unix(1796331805, 123456789)
	tests := []struct {
		name      string
		notBefore time.Time
		body      string
		ok        bool
	}{
		{"not checked", time.Time{}, hbarOK, true},
		{"settled after", consensus.Add(-time.Nanosecond), hbarOK, true},
		{"settled exactly then", consensus, hbarOK, true},
		{"settled before", consensus.Add(time.Nanosecond), hbarOK, false},
		{"an old payment", consensus.Add(2 * time.Minute), hbarOK, false},
		{"no consensus time", consensus, `{"transactions":[{"transaction_id":"` + testDashed + `","result":"SUCCESS","nonce":0,"scheduled":false,"transfers":` + hbarTransfers + `}]}`, false},
		{"unreadable consensus time", consensus, strings.Replace(hbarOK, "1796331805.123456789", "yesterday", 1), false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c, _ := newMirror(t, response{200, tt.body})
			want := hbarWant
			want.NotBefore = tt.notBefore
			err := confirm(t, c, want)
			if tt.ok && err != nil {
				t.Errorf("Confirm: %v", err)
			}
			if !tt.ok && !errors.Is(err, ErrMismatch) {
				t.Errorf("err = %v, want ErrMismatch", err)
			}
		})
	}
}
