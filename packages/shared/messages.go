package shared

import (
	"bytes"
	"encoding/json"
)

type Message interface {
	MessageType() string
}

type PlanLine struct {
	Provider  string `json:"provider"`
	Model     string `json:"model"`
	Calls     int64  `json:"calls"`
	UnitPrice string `json:"unitPrice"`
}

type GrantRequest struct {
	V        int        `json:"v"`
	Type     string     `json:"type"`
	GrantID  string     `json:"grantId"`
	Lab      string     `json:"lab"`
	Title    string     `json:"title"`
	SpecURI  string     `json:"specUri"`
	SpecHash string     `json:"specHash"`
	Plan     []PlanLine `json:"plan"`
	Budget   string     `json:"budget"`
	FundBy   int64      `json:"fundBy"`
	SpendBy  int64      `json:"spendBy"`
	Account  string     `json:"account"`
}

type Quote struct {
	HbarIn  string `json:"hbarIn"`
	UsdcOut string `json:"usdcOut"`
	At      int64  `json:"at"`
}

type TreasuryDecision struct {
	V             int     `json:"v"`
	Type          string  `json:"type"`
	DecisionID    string  `json:"decisionId"`
	Donor         string  `json:"donor"`
	PolicyHash    string  `json:"policyHash"`
	InputsHash    string  `json:"inputsHash"`
	Quote         Quote   `json:"quote"`
	SlippageLimit int64   `json:"slippageLimit"`
	Action        string  `json:"action"`
	Amount        string  `json:"amount"`
	Reason        string  `json:"reason"`
	Verdict       string  `json:"verdict"`
	FailedRule    *string `json:"failedRule,omitempty"`
}

type TreasurySwap struct {
	V          int    `json:"v"`
	Type       string `json:"type"`
	DecisionID string `json:"decisionId"`
	HbarIn     string `json:"hbarIn"`
	UsdcOut    string `json:"usdcOut"`
	MinOut     string `json:"minOut"`
	TxID       string `json:"txId"`
}

type FundingChecks struct {
	LabName    bool `json:"labName"`
	AccountKey bool `json:"accountKey"`
	Providers  bool `json:"providers"`
	Budget     bool `json:"budget"`
	Mandate    bool `json:"mandate"`
}

type GrantFunding struct {
	V       int           `json:"v"`
	Type    string        `json:"type"`
	GrantID string        `json:"grantId"`
	Donor   string        `json:"donor"`
	Amount  string        `json:"amount"`
	TxID    string        `json:"txId"`
	Checks  FundingChecks `json:"checks"`
}

type GrantResult struct {
	V          int    `json:"v"`
	Type       string `json:"type"`
	GrantID    string `json:"grantId"`
	ResultURI  string `json:"resultUri"`
	ResultHash string `json:"resultHash"`
}

type Refund struct {
	To     string `json:"to"`
	Amount string `json:"amount"`
	TxID   string `json:"txId"`
}

type GrantClosed struct {
	V       int      `json:"v"`
	Type    string   `json:"type"`
	GrantID string   `json:"grantId"`
	Spent   string   `json:"spent"`
	Refunds []Refund `json:"refunds"`
}

type PolicyDecision struct {
	V               int     `json:"v"`
	Type            string  `json:"type"`
	GrantID         string  `json:"grantId"`
	Provider        string  `json:"provider"`
	ResolvedAccount *string `json:"resolvedAccount,omitempty"`
	EnsBlock        *int64  `json:"ensBlock,omitempty"`
	Amount          string  `json:"amount"`
	Approved        bool    `json:"approved"`
	TxID            *string `json:"txId,omitempty"`
	Reason          *string `json:"reason,omitempty"`
}

type UsageReceipt struct {
	V         int     `json:"v"`
	Type      string  `json:"type"`
	GrantID   *string `json:"grantId,omitempty"`
	Provider  string  `json:"provider"`
	TxID      string  `json:"txId"`
	Model     string  `json:"model"`
	ModelHash string  `json:"modelHash"`
	Seed      int64   `json:"seed"`
	TokensIn  int64   `json:"tokensIn"`
	TokensOut int64   `json:"tokensOut"`
	Amount    string  `json:"amount"`
	ReqHash   string  `json:"reqHash"`
	ResHash   string  `json:"resHash"`
}

type AuditResult struct {
	V        int    `json:"v"`
	Type     string `json:"type"`
	TxID     string `json:"txId"`
	Provider string `json:"provider"`
	Verdict  string `json:"verdict"`
	Method   string `json:"method"`
}

type ProviderDelisted struct {
	V        int    `json:"v"`
	Type     string `json:"type"`
	Provider string `json:"provider"`
	Reason   string `json:"reason"`
}

func (m GrantClosed) MarshalJSON() ([]byte, error) {
	type plain GrantClosed
	if m.Refunds == nil {
		m.Refunds = []Refund{}
	}
	return json.Marshal(plain(m))
}

func (GrantRequest) MessageType() string     { return "grant.request" }
func (TreasuryDecision) MessageType() string { return "treasury.decision" }
func (TreasurySwap) MessageType() string     { return "treasury.swap" }
func (GrantFunding) MessageType() string     { return "grant.funding" }
func (GrantResult) MessageType() string      { return "grant.result" }
func (GrantClosed) MessageType() string      { return "grant.closed" }
func (PolicyDecision) MessageType() string   { return "policy.decision" }
func (UsageReceipt) MessageType() string     { return "usage.receipt" }
func (AuditResult) MessageType() string      { return "audit.result" }
func (ProviderDelisted) MessageType() string { return "provider.delisted" }

type messageDecoder func(canonical []byte) (Message, error)

func decodeAs[T Message](canonical []byte) (Message, error) {
	var message T
	decoder := json.NewDecoder(bytes.NewReader(canonical))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&message); err != nil {
		return nil, err
	}
	return message, nil
}

var messageDecoders = map[string]messageDecoder{
	GrantRequest{}.MessageType():     decodeAs[GrantRequest],
	TreasuryDecision{}.MessageType(): decodeAs[TreasuryDecision],
	TreasurySwap{}.MessageType():     decodeAs[TreasurySwap],
	GrantFunding{}.MessageType():     decodeAs[GrantFunding],
	GrantResult{}.MessageType():      decodeAs[GrantResult],
	GrantClosed{}.MessageType():      decodeAs[GrantClosed],
	PolicyDecision{}.MessageType():   decodeAs[PolicyDecision],
	UsageReceipt{}.MessageType():     decodeAs[UsageReceipt],
	AuditResult{}.MessageType():      decodeAs[AuditResult],
	ProviderDelisted{}.MessageType(): decodeAs[ProviderDelisted],
}
