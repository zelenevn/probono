package shared

type ReasonCode string

const (
	TooLarge           ReasonCode = "too_large"
	InvalidJSON        ReasonCode = "invalid_json"
	NotAnObject        ReasonCode = "not_an_object"
	UnsupportedVersion ReasonCode = "unsupported_version"
	UnknownType        ReasonCode = "unknown_type"
	SchemaViolation    ReasonCode = "schema_violation"
	BudgetMismatch     ReasonCode = "budget_mismatch"
	DeadlineOrder      ReasonCode = "deadline_order"
	NotCanonical       ReasonCode = "not_canonical"
)

var ReasonCodes = []ReasonCode{
	TooLarge, InvalidJSON, NotAnObject, UnsupportedVersion,
	UnknownType, SchemaViolation, BudgetMismatch, DeadlineOrder, NotCanonical,
}

type ValidationError struct {
	Reason ReasonCode
	Detail string
}

func (e *ValidationError) Error() string {
	return string(e.Reason) + ": " + e.Detail
}

func fail(reason ReasonCode, detail string) *ValidationError {
	return &ValidationError{Reason: reason, Detail: detail}
}
