package shared

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
)

var ErrInvalidRequest = errors.New("invalid inference request")

type ChatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type InferenceRequest struct {
	Model       string        `json:"model"`
	Template    string        `json:"template"`
	Messages    []ChatMessage `json:"messages"`
	Seed        int64         `json:"seed"`
	Temperature int           `json:"temperature"`
	MaxTokens   int64         `json:"maxTokens"`
}

func CanonicalRequestJSON(raw []byte) (string, error) {
	value, err := decodeJSON(raw)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	value = normalizeNumbers(value)
	compiled, err := loadSchemas()
	if err != nil {
		return "", err
	}
	if err := compiled.inferenceRequest.Validate(value); err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	canonical, err := Canonicalize(value)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	return canonical, nil
}

func ReqHashJSON(raw []byte) (string, error) {
	canonical, err := CanonicalRequestJSON(raw)
	if err != nil {
		return "", err
	}
	return SHA256Hex([]byte(canonical)), nil
}

func ReqHash(request InferenceRequest) (string, error) {
	if request.Messages == nil {
		request.Messages = []ChatMessage{}
	}
	if hasInvalidUTF8(reflect.ValueOf(request)) {
		return "", fmt.Errorf("%w: string is not valid UTF-8", ErrInvalidRequest)
	}
	raw, err := json.Marshal(request)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	return ReqHashJSON(raw)
}

func ResHash(output string) string {
	return SHA256Hex([]byte(output))
}
