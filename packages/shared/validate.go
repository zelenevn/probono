package shared

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"strconv"
	"unicode/utf8"
)

const MaxMessageBytes = 1024

func CheckBudget(request GrantRequest) bool {
	budget, ok := new(big.Int).SetString(request.Budget, 10)
	if !ok {
		return false
	}
	planned := new(big.Int)
	for _, line := range request.Plan {
		unitPrice, ok := new(big.Int).SetString(line.UnitPrice, 10)
		if !ok {
			return false
		}
		planned.Add(planned, unitPrice.Mul(unitPrice, big.NewInt(line.Calls)))
	}
	return planned.Cmp(budget) == 0
}

func (request GrantRequest) checkRules() *ValidationError {
	if !CheckBudget(request) {
		return fail(BudgetMismatch, fmt.Sprintf("budget %s is not the sum of calls × unitPrice", request.Budget))
	}
	if request.FundBy > request.SpendBy {
		return fail(DeadlineOrder, fmt.Sprintf("fundBy %d is after spendBy %d", request.FundBy, request.SpendBy))
	}
	return nil
}

type ruleChecker interface {
	checkRules() *ValidationError
}

func normalizeNumber(number float64, err error) json.Number {
	switch {
	case err != nil:
		return json.Number(strconv.FormatFloat(math.Copysign(1, number), 'g', -1, 64) + "e400")
	case number == math.Trunc(number) && math.Abs(number) <= maxSafeInteger:
		return json.Number(strconv.FormatInt(int64(number), 10))
	default:
		return json.Number(strconv.FormatFloat(number, 'g', -1, 64))
	}
}

func normalizeNumbers(value any) any {
	switch v := value.(type) {
	case json.Number:
		return normalizeNumber(strconv.ParseFloat(string(v), 64))
	case float64:
		return normalizeNumber(v, nil)
	case int:
		return normalizeNumber(float64(v), nil)
	case int64:
		return normalizeNumber(float64(v), nil)
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = normalizeNumbers(item)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(v))
		for key, item := range v {
			out[key] = normalizeNumbers(item)
		}
		return out
	default:
		return value
	}
}

func validate(value any) (Message, []byte, error) {
	object, ok := normalizeNumbers(value).(map[string]any)
	if !ok {
		return nil, nil, fail(NotAnObject, "a message must be a JSON object")
	}
	if version, ok := object["v"].(json.Number); !ok || version != "1" {
		return nil, nil, fail(UnsupportedVersion, fmt.Sprintf("v must be 1, got %v", object["v"]))
	}
	compiled, err := loadSchemas()
	if err != nil {
		return nil, nil, err
	}
	msgType, _ := object["type"].(string)
	schema, ok := compiled.messages[msgType]
	if !ok {
		return nil, nil, fail(UnknownType, fmt.Sprintf("unknown message type %v", object["type"]))
	}
	if err := schema.Validate(object); err != nil {
		return nil, nil, fail(SchemaViolation, err.Error())
	}
	canonical, err := Canonicalize(object)
	if err != nil {
		return nil, nil, fail(NotCanonical, err.Error())
	}
	message, err := messageDecoders[msgType]([]byte(canonical))
	if err != nil {
		return nil, nil, fail(SchemaViolation, err.Error())
	}
	if checker, ok := message.(ruleChecker); ok {
		if failure := checker.checkRules(); failure != nil {
			return nil, nil, failure
		}
	}
	if len(canonical) > MaxMessageBytes {
		return nil, nil, fail(TooLarge, fmt.Sprintf("%d bytes, the limit is %d", len(canonical), MaxMessageBytes))
	}
	return message, []byte(canonical), nil
}

func ValidateValue(value any) (Message, error) {
	message, _, err := validate(value)
	return message, err
}

func DecodeMessage(raw []byte) (Message, error) {
	if len(raw) > MaxMessageBytes {
		return nil, fail(TooLarge, fmt.Sprintf("%d bytes, the limit is %d", len(raw), MaxMessageBytes))
	}
	if !utf8.Valid(raw) {
		return nil, fail(InvalidJSON, "message is not valid UTF-8")
	}
	value, err := decodeJSON(raw)
	if err != nil {
		return nil, fail(InvalidJSON, err.Error())
	}
	message, canonical, err := validate(value)
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(canonical, raw) {
		return nil, fail(NotCanonical, "the bytes are not the canonical JSON of the message")
	}
	return message, nil
}

func EncodeMessage(message Message) ([]byte, error) {
	canonical, err := Canonicalize(message)
	if err != nil {
		return nil, fail(NotCanonical, err.Error())
	}
	value, err := decodeJSON([]byte(canonical))
	if err != nil {
		return nil, fail(NotCanonical, err.Error())
	}
	_, encoded, err := validate(value)
	return encoded, err
}
