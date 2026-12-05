// Package grant reads the grant messages off the request feed: grant.request,
// grant.result and grant.closed.
//
// The message formats are packages/shared/schemas/messages/grant.*.json. Like
// the receipt package, this package reads them itself rather than depend on
// the shared module, so the indexer still builds from its own folder; a test
// checks it against the shared fixtures. What it shares with the receipt
// package is in package defs.
package grant

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"

	"github.com/zelenevn/probono/backend/indexer/internal/defs"
	"github.com/zelenevn/probono/backend/indexer/internal/jcs"
	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
)

// Notice types.
const (
	Result = "grant.result"
	Closed = "grant.closed"
)

// requestType is the type of a grant.request.
const requestType = "grant.request"

// Why a grant.request names no grant account the operator opened for the
// account that posted it.
const (
	// NoAccount: the Mirror Node does not show the account.
	NoAccount = "no_account"
	// NotCreatedByOperator: no account-creation transaction paid by the
	// operator made the account.
	NotCreatedByOperator = "not_created_by_operator"
	// CreationMemoMismatch: the creation transaction's memo is not
	// "probono:grant:<grantId> lab:<account>" for the request's grant ID.
	CreationMemoMismatch = "creation_memo_mismatch"
	// AccountMemoMismatch: the account's memo is not
	// "probono:grant:<grantId>" for the request's grant ID.
	AccountMemoMismatch = "account_memo_mismatch"
	// NotFromLab: the request was posted by another account than the lab the
	// account was opened for.
	NotFromLab = "not_from_lab"
)

// The limits of the grant.request schema beyond defs.json's. Lengths are in
// code points, as JSON Schema counts them.
const (
	// maxTitleLength is the limit of a grant's title.
	maxTitleLength = 80
	// maxPlanLines is the most lines a plan may have.
	maxPlanLines = 4
)

// IDPattern is a grant ID by the schema (defs.json, id).
const IDPattern = defs.IDPattern

// creationMemoPattern is the signer's (registry-rebuild.ts); the parts are
// checked apart.
var creationMemoPattern = regexp.MustCompile(`^probono:grant:([^ ]+) lab:([^ ]+)$`)

var (
	errMissing = errors.New("a required field is missing")
	// errNotCanonical is the refusal of a message that is right in every
	// way but its bytes.
	errNotCanonical = errors.New("not canonical JSON")
)

// PlanLine is one line of a grant's plan.
type PlanLine struct {
	Provider string
	Model    string
	Calls    int64
	// UnitPrice is in USDC's smallest unit, decimal digits; it can exceed
	// int64.
	UnitPrice string
}

// Terms are the fields of a grant.request.
type Terms struct {
	GrantID string
	// Lab is the ENS name the request gives; the indexer does not resolve it.
	Lab      string
	Title    string
	SpecURI  string
	SpecHash string
	Plan     []PlanLine
	// Budget is in USDC's smallest unit, decimal digits; it can exceed int64.
	Budget string
	// FundBy and SpendBy are Unix seconds.
	FundBy  int64
	SpendBy int64
	Account string
}

// NoticeFields are the parts of a grant.result or grant.closed the indexer
// keeps apart from the message.
type NoticeFields struct {
	// Type is Result or Closed.
	Type    string
	GrantID string
}

// Grant is a grant the indexer accepted from the request feed: a
// grant.request that names an account the operator opened for the grant,
// posted by the lab the account was opened for.
type Grant struct {
	Topic    string
	Sequence int64
	// Consensus is the request's consensus time in nanoseconds since the
	// epoch.
	Consensus int64
	// LabAccount is the account that paid for the request: the lab the
	// account was opened for.
	LabAccount string
	Terms
	// AccountCreated is the consensus time of the account's creation, in
	// nanoseconds; CreationTxID is the transaction that created it.
	AccountCreated int64
	CreationTxID   string
	// Message is the grant.request as posted: canonical JSON, valid UTF-8.
	Message []byte
}

// Notice is a grant.result or a grant.closed as it was posted on the feed,
// by anyone. Whose notice counts is decided when it is read.
type Notice struct {
	Topic     string
	Sequence  int64
	Consensus int64
	// PostedBy is the account that paid for the message, set by the network.
	PostedBy string
	NoticeFields
	// Message is the notice as posted: canonical JSON, valid UTF-8.
	Message []byte
}

// The wire structs are the messages as JSON. Pointers tell a missing field
// from a zero one. Integers are kept as they were written: a json.Number
// would also take a string of digits, which the schemas refuse, and only the
// written form tells 1 from 1.0 or 1e0.

type requestWire struct {
	V        *json.RawMessage `json:"v"`
	Type     *string          `json:"type"`
	GrantID  *string          `json:"grantId"`
	Lab      *string          `json:"lab"`
	Title    *string          `json:"title"`
	SpecURI  *string          `json:"specUri"`
	SpecHash *string          `json:"specHash"`
	Plan     *[]planWire      `json:"plan"`
	Budget   *string          `json:"budget"`
	FundBy   *json.RawMessage `json:"fundBy"`
	SpendBy  *json.RawMessage `json:"spendBy"`
	Account  *string          `json:"account"`
}

type planWire struct {
	Provider  *string          `json:"provider"`
	Model     *string          `json:"model"`
	Calls     *json.RawMessage `json:"calls"`
	UnitPrice *string          `json:"unitPrice"`
}

// noticeWire holds the fields of both notice types, so one read finds the
// type; each type then refuses the other's fields.
type noticeWire struct {
	V       *json.RawMessage `json:"v"`
	Type    *string          `json:"type"`
	GrantID *string          `json:"grantId"`
	// grant.result
	ResultURI  *string `json:"resultUri"`
	ResultHash *string `json:"resultHash"`
	// grant.closed
	Spent   *string       `json:"spent"`
	Refunds *[]refundWire `json:"refunds"`
}

type refundWire struct {
	To     *string `json:"to"`
	Amount *string `json:"amount"`
	TxID   *string `json:"txId"`
}

// ParseRequest checks payload as a grant.request by the rules every reader
// of the feed applies (packages/shared/validate.go): at most 1024 bytes of
// UTF-8, a grant.request by the schema, a budget equal to the sum of calls ×
// unitPrice, fundBy not after spendBy, and the canonical JSON (RFC 8785) of
// that request byte for byte.
func ParseRequest(payload []byte) (Terms, error) {
	var w requestWire
	if err := defs.Decode(payload, &w, requestType); err != nil {
		return Terms{}, err
	}
	terms, err := w.terms()
	if err != nil {
		return Terms{}, err
	}
	switch {
	case !budgetMatches(terms):
		return Terms{}, errors.New("budget is not the sum of calls × unitPrice")
	case terms.FundBy > terms.SpendBy:
		return Terms{}, errors.New("fundBy is after spendBy")
	case !bytes.Equal(canonicalRequest(terms), payload):
		return Terms{}, errNotCanonical
	}
	return terms, nil
}

// ParseNotice checks payload as a grant.result or a grant.closed by the same
// rules.
func ParseNotice(payload []byte) (NoticeFields, error) {
	var w noticeWire
	if err := defs.Decode(payload, &w, "grant notice"); err != nil {
		return NoticeFields{}, err
	}
	switch {
	case w.Type == nil || (*w.Type != Result && *w.Type != Closed):
		return NoticeFields{}, errors.New("not a grant.result or grant.closed")
	case !isOne(w.V):
		return NoticeFields{}, errors.New("v is not 1")
	case w.GrantID == nil:
		return NoticeFields{}, errMissing
	case !defs.IsID(*w.GrantID):
		return NoticeFields{}, errors.New("malformed grant ID")
	}
	var canonical []byte
	var err error
	if *w.Type == Result {
		canonical, err = w.result()
	} else {
		canonical, err = w.closed()
	}
	if err != nil {
		return NoticeFields{}, err
	}
	if !bytes.Equal(canonical, payload) {
		return NoticeFields{}, errNotCanonical
	}
	return NoticeFields{Type: *w.Type, GrantID: *w.GrantID}, nil
}

// NoticeFrom reads one message off the feed as a notice. The error says why
// the message is not one.
func NoticeFrom(topic string, m mirror.Message) (Notice, error) {
	fields, err := ParseNotice(m.Payload)
	if err != nil {
		return Notice{}, err
	}
	return Notice{
		Topic:        topic,
		Sequence:     m.Sequence,
		Consensus:    m.Consensus,
		PostedBy:     m.Payer,
		NoticeFields: fields,
		Message:      m.Payload,
	}, nil
}

// ValidID reports whether id is a grant ID by the schema. One that is not
// cannot name a grant.
func ValidID(id string) bool {
	return defs.IsID(id)
}

// AccountMemo is the memo the policy signer gives a grant's account.
func AccountMemo(grantID string) string {
	return "probono:grant:" + grantID
}

// ParseCreationMemo reads the memo of the transaction that created a grant's
// account, "probono:grant:<grantId> lab:<labAccountId>".
func ParseCreationMemo(memo string) (grantID, lab string, ok bool) {
	m := creationMemoPattern.FindStringSubmatch(memo)
	if m == nil || !defs.IsID(m[1]) || !defs.IsAccount(m[2]) {
		return "", "", false
	}
	return m[1], m[2], true
}

// Check reports why the request, posted by payer, does not name an account
// the operator opened for its grant and for payer, or "" when it does.
// origin is what the Mirror Node shows about the request's account.
//
// The rules are those of the signer's registry rebuild that rest on how the
// account came to be (parseCreationMemo and skipReason in
// backend/policy-signer/src/registry-rebuild.ts), plus who posted the
// request. The first that fails is the reason: who created the account, then
// what its creation said it was for, then the account's own memo, then who
// posted the request.
//
// The rebuild also skips an account that was deleted, and one whose key does
// not hold the signer's policy key; Check does neither. A deletion comes
// after the request and would make the grants depend on when the feed was
// read, and the indexer does not know the policy key. So the indexer may list
// a grant the signer no longer keeps, or one a signer with another policy key
// opened through the same operator.
func Check(terms Terms, payer string, origin mirror.Origin, operator string) string {
	grantID, lab, readable := ParseCreationMemo(origin.CreationMemo)
	switch {
	// What is shown about another account shows nothing about who created
	// this one.
	case origin.Account != terms.Account:
		return NotCreatedByOperator
	case origin.CreationTxID == "" || origin.Creator != operator:
		return NotCreatedByOperator
	case !readable || grantID != terms.GrantID:
		return CreationMemoMismatch
	case origin.Memo != AccountMemo(terms.GrantID):
		return AccountMemoMismatch
	case payer != lab:
		return NotFromLab
	}
	return ""
}

// terms checks the fields of a grant.request by the schema.
func (w requestWire) terms() (Terms, error) {
	switch {
	case w.Type == nil || *w.Type != requestType:
		return Terms{}, errors.New("not a grant.request")
	case !isOne(w.V):
		return Terms{}, errors.New("v is not 1")
	case w.GrantID == nil || w.Lab == nil || w.Title == nil || w.SpecURI == nil || w.SpecHash == nil ||
		w.Plan == nil || w.Budget == nil || w.FundBy == nil || w.SpendBy == nil || w.Account == nil:
		return Terms{}, errMissing
	case !defs.IsID(*w.GrantID):
		return Terms{}, errors.New("malformed grant ID")
	case !defs.IsName(*w.Lab):
		return Terms{}, errors.New("lab is not an ENS name")
	case !defs.HasLength(*w.Title, 1, maxTitleLength):
		return Terms{}, errors.New("title is empty or over 80 characters")
	case !defs.IsURI(*w.SpecURI):
		return Terms{}, errors.New("specUri is empty or over 200 characters")
	case !defs.IsHash(*w.SpecHash):
		return Terms{}, errors.New("malformed spec hash")
	case !defs.IsAmount(*w.Budget):
		return Terms{}, errors.New("malformed budget")
	case !defs.IsAccount(*w.Account):
		return Terms{}, errors.New("malformed account")
	case len(*w.Plan) == 0 || len(*w.Plan) > maxPlanLines:
		return Terms{}, errors.New("the plan does not have 1 to 4 lines")
	}
	fundBy, ok := defs.Integer(*w.FundBy, 0)
	if !ok {
		return Terms{}, errors.New("fundBy is not a time")
	}
	spendBy, ok := defs.Integer(*w.SpendBy, 0)
	if !ok {
		return Terms{}, errors.New("spendBy is not a time")
	}
	plan := make([]PlanLine, 0, len(*w.Plan))
	for _, pw := range *w.Plan {
		line, err := pw.line()
		if err != nil {
			return Terms{}, err
		}
		plan = append(plan, line)
	}
	return Terms{
		GrantID:  *w.GrantID,
		Lab:      *w.Lab,
		Title:    *w.Title,
		SpecURI:  *w.SpecURI,
		SpecHash: *w.SpecHash,
		Plan:     plan,
		Budget:   *w.Budget,
		FundBy:   fundBy,
		SpendBy:  spendBy,
		Account:  *w.Account,
	}, nil
}

// line checks one line of a plan by the schema.
func (w planWire) line() (PlanLine, error) {
	switch {
	case w.Provider == nil || w.Model == nil || w.Calls == nil || w.UnitPrice == nil:
		return PlanLine{}, errMissing
	case !defs.IsName(*w.Provider):
		return PlanLine{}, errors.New("provider is not an ENS name")
	case !defs.IsModel(*w.Model):
		return PlanLine{}, errors.New("model name is empty or over 64 characters")
	case !defs.IsAmount(*w.UnitPrice):
		return PlanLine{}, errors.New("malformed unit price")
	}
	calls, ok := defs.Integer(*w.Calls, 1)
	if !ok {
		return PlanLine{}, errors.New("calls is not a positive integer")
	}
	return PlanLine{Provider: *w.Provider, Model: *w.Model, Calls: calls, UnitPrice: *w.UnitPrice}, nil
}

// result checks the fields of a grant.result and writes it canonically.
func (w noticeWire) result() ([]byte, error) {
	switch {
	case w.Spent != nil || w.Refunds != nil:
		return nil, errors.New("a field a grant.result does not have")
	case w.ResultURI == nil || w.ResultHash == nil:
		return nil, errMissing
	case !defs.IsURI(*w.ResultURI):
		return nil, errors.New("resultUri is empty or over 200 characters")
	case !defs.IsHash(*w.ResultHash):
		return nil, errors.New("malformed result hash")
	}
	var b bytes.Buffer
	b.WriteString(`{"grantId":`)
	jcs.WriteString(&b, *w.GrantID)
	b.WriteString(`,"resultHash":`)
	jcs.WriteString(&b, *w.ResultHash)
	b.WriteString(`,"resultUri":`)
	jcs.WriteString(&b, *w.ResultURI)
	b.WriteString(`,"type":"grant.result","v":1}`)
	return b.Bytes(), nil
}

// closed checks the fields of a grant.closed and writes it canonically.
func (w noticeWire) closed() ([]byte, error) {
	switch {
	case w.ResultURI != nil || w.ResultHash != nil:
		return nil, errors.New("a field a grant.closed does not have")
	case w.Spent == nil || w.Refunds == nil:
		return nil, errMissing
	case !defs.IsAmount(*w.Spent):
		return nil, errors.New("malformed spent amount")
	}
	for _, r := range *w.Refunds {
		switch {
		case r.To == nil || r.Amount == nil || r.TxID == nil:
			return nil, errMissing
		case !defs.IsAccount(*r.To):
			return nil, errors.New("a refund to a malformed account")
		case !defs.IsAmount(*r.Amount):
			return nil, errors.New("malformed refund amount")
		case !defs.IsTxID(*r.TxID):
			return nil, errors.New("malformed refund transaction ID")
		}
	}
	var b bytes.Buffer
	b.WriteString(`{"grantId":`)
	jcs.WriteString(&b, *w.GrantID)
	b.WriteString(`,"refunds":[`)
	for i, r := range *w.Refunds {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`{"amount":`)
		jcs.WriteString(&b, *r.Amount)
		b.WriteString(`,"to":`)
		jcs.WriteString(&b, *r.To)
		b.WriteString(`,"txId":`)
		jcs.WriteString(&b, *r.TxID)
		b.WriteByte('}')
	}
	b.WriteString(`],"spent":`)
	jcs.WriteString(&b, *w.Spent)
	b.WriteString(`,"type":"grant.closed","v":1}`)
	return b.Bytes(), nil
}

// canonicalRequest writes checked terms the way the lab's client does: keys
// in the order RFC 8785 sorts them, no whitespace, integers as plain digits.
func canonicalRequest(t Terms) []byte {
	var b bytes.Buffer
	b.WriteString(`{"account":`)
	jcs.WriteString(&b, t.Account)
	b.WriteString(`,"budget":`)
	jcs.WriteString(&b, t.Budget)
	fmt.Fprintf(&b, `,"fundBy":%d,"grantId":`, t.FundBy)
	jcs.WriteString(&b, t.GrantID)
	b.WriteString(`,"lab":`)
	jcs.WriteString(&b, t.Lab)
	b.WriteString(`,"plan":[`)
	for i, line := range t.Plan {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, `{"calls":%d,"model":`, line.Calls)
		jcs.WriteString(&b, line.Model)
		b.WriteString(`,"provider":`)
		jcs.WriteString(&b, line.Provider)
		b.WriteString(`,"unitPrice":`)
		jcs.WriteString(&b, line.UnitPrice)
		b.WriteByte('}')
	}
	b.WriteString(`],"specHash":`)
	jcs.WriteString(&b, t.SpecHash)
	b.WriteString(`,"specUri":`)
	jcs.WriteString(&b, t.SpecURI)
	fmt.Fprintf(&b, `,"spendBy":%d,"title":`, t.SpendBy)
	jcs.WriteString(&b, t.Title)
	b.WriteString(`,"type":"grant.request","v":1}`)
	return b.Bytes()
}

// budgetMatches is CheckBudget of packages/shared/validate.go: the budget is
// the sum of calls × unitPrice. Big integers, since an amount may exceed
// int64 and a product of one with calls often does.
func budgetMatches(t Terms) bool {
	budget, ok := new(big.Int).SetString(t.Budget, 10)
	if !ok {
		return false
	}
	planned := new(big.Int)
	for _, line := range t.Plan {
		unitPrice, ok := new(big.Int).SetString(line.UnitPrice, 10)
		if !ok {
			return false
		}
		planned.Add(planned, unitPrice.Mul(unitPrice, big.NewInt(line.Calls)))
	}
	return planned.Cmp(budget) == 0
}

// isOne reports whether v is the version this package reads, the number 1.
func isOne(v *json.RawMessage) bool {
	return v != nil && string(*v) == "1"
}
