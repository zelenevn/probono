package shared

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const maxSafeInteger = 1<<53 - 1

var ErrNotCanonicalizable = errors.New("value cannot be canonicalized")

func notCanonicalizable(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrNotCanonicalizable, fmt.Sprintf(format, args...))
}

func Canonicalize(value any) (string, error) {
	var out strings.Builder
	if err := writeCanonical(&out, value); err != nil {
		return "", err
	}
	return out.String(), nil
}

func writeCanonical(out *strings.Builder, value any) error {
	switch v := value.(type) {
	case nil:
		return notCanonicalizable("null is not allowed")
	case bool:
		out.WriteString(strconv.FormatBool(v))
		return nil
	case string:
		return writeCanonicalString(out, v)
	case json.Number:
		return writeCanonicalNumber(out, string(v))
	case float64:
		return writeSafeInteger(out, v)
	case int:
		return writeSafeInteger(out, float64(v))
	case int64:
		if v > maxSafeInteger || v < -maxSafeInteger {
			return notCanonicalizable("integer %d is outside the safe range", v)
		}
		out.WriteString(strconv.FormatInt(v, 10))
		return nil
	case []any:
		return writeCanonicalArray(out, v)
	case map[string]any:
		return writeCanonicalObject(out, v)
	default:
		return writeCanonicalViaJSON(out, value)
	}
}

func writeCanonicalNumber(out *strings.Builder, text string) error {
	number, err := strconv.ParseFloat(text, 64)
	if err != nil {
		return notCanonicalizable("number %s is out of range", text)
	}
	return writeSafeInteger(out, number)
}

func writeSafeInteger(out *strings.Builder, number float64) error {
	if number != math.Trunc(number) || math.Abs(number) > maxSafeInteger {
		return notCanonicalizable("only safe integers are allowed, got %v", number)
	}
	out.WriteString(strconv.FormatInt(int64(number), 10))
	return nil
}

func writeCanonicalString(out *strings.Builder, text string) error {
	if !utf8.ValidString(text) {
		return notCanonicalizable("string is not valid UTF-8")
	}
	out.WriteByte('"')
	for _, r := range text {
		switch r {
		case '"':
			out.WriteString(`\"`)
		case '\\':
			out.WriteString(`\\`)
		case '\b':
			out.WriteString(`\b`)
		case '\f':
			out.WriteString(`\f`)
		case '\n':
			out.WriteString(`\n`)
		case '\r':
			out.WriteString(`\r`)
		case '\t':
			out.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(out, `\u%04x`, r)
			} else {
				out.WriteRune(r)
			}
		}
	}
	out.WriteByte('"')
	return nil
}

func writeCanonicalArray(out *strings.Builder, items []any) error {
	out.WriteByte('[')
	for i, item := range items {
		if i > 0 {
			out.WriteByte(',')
		}
		if err := writeCanonical(out, item); err != nil {
			return err
		}
	}
	out.WriteByte(']')
	return nil
}

func compareUTF16(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

func writeCanonicalObject(out *strings.Builder, object map[string]any) error {
	keys := make([]string, 0, len(object))
	for key := range object {
		keys = append(keys, key)
	}
	slices.SortFunc(keys, compareUTF16)
	out.WriteByte('{')
	for i, key := range keys {
		if i > 0 {
			out.WriteByte(',')
		}
		if err := writeCanonicalString(out, key); err != nil {
			return err
		}
		out.WriteByte(':')
		if err := writeCanonical(out, object[key]); err != nil {
			return err
		}
	}
	out.WriteByte('}')
	return nil
}

func hasInvalidUTF8(value reflect.Value) bool {
	switch value.Kind() {
	case reflect.String:
		return !utf8.ValidString(value.String())
	case reflect.Pointer, reflect.Interface:
		return !value.IsNil() && hasInvalidUTF8(value.Elem())
	case reflect.Struct:
		for i := range value.NumField() {
			if value.Type().Field(i).IsExported() && hasInvalidUTF8(value.Field(i)) {
				return true
			}
		}
	case reflect.Slice, reflect.Array:
		for i := range value.Len() {
			if hasInvalidUTF8(value.Index(i)) {
				return true
			}
		}
	case reflect.Map:
		iter := value.MapRange()
		for iter.Next() {
			if hasInvalidUTF8(iter.Key()) || hasInvalidUTF8(iter.Value()) {
				return true
			}
		}
	}
	return false
}

func writeCanonicalViaJSON(out *strings.Builder, value any) error {
	if hasInvalidUTF8(reflect.ValueOf(value)) {
		return notCanonicalizable("string is not valid UTF-8")
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return notCanonicalizable("%v", err)
	}
	generic, err := decodeJSON(raw)
	if err != nil {
		return notCanonicalizable("%v", err)
	}
	return writeCanonical(out, generic)
}

func decodeJSON(raw []byte) (any, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, errors.New("unexpected data after the JSON value")
	}
	return value, nil
}
