package server

import (
	"encoding/json"
	"maps"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/indexer/internal/store"
)

func loadSpec(t *testing.T) map[string]any {
	t.Helper()
	var spec map[string]any
	if err := json.Unmarshal(openAPISpec, &spec); err != nil {
		t.Fatalf("openapi.json: %v", err)
	}
	return spec
}

// walk follows nested JSON objects by key.
func walk(t *testing.T, v any, keys ...string) any {
	t.Helper()
	for _, k := range keys {
		m, ok := v.(map[string]any)
		if !ok {
			t.Fatalf("%s: not an object", strings.Join(keys, "."))
		}
		v = m[k]
	}
	return v
}

func TestDocsEndpoints(t *testing.T) {
	h := newServer(&fakeStore{}, time.Time{})
	tests := []struct {
		path, contentType, contains string
	}{
		{"/openapi.json", "application/json", `"openapi": "3.1.0"`},
		{"/docs", "text/html; charset=utf-8", `url: "openapi.json"`},
	}
	for _, test := range tests {
		rec := get(t, h, http.MethodGet, test.path)
		if rec.Code != http.StatusOK {
			t.Errorf("%s: status = %d", test.path, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); ct != test.contentType {
			t.Errorf("%s: Content-Type = %q", test.path, ct)
		}
		if !strings.Contains(rec.Body.String(), test.contains) {
			t.Errorf("%s: body does not contain %q", test.path, test.contains)
		}
		if rec := get(t, h, http.MethodPost, test.path); rec.Code != http.StatusMethodNotAllowed {
			t.Errorf("POST %s: status = %d", test.path, rec.Code)
		}
	}

	rec := get(t, h, http.MethodGet, "/")
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/docs" {
		t.Errorf("GET /: status %d, Location %q", rec.Code, rec.Header().Get("Location"))
	}
	if rec := get(t, h, http.MethodGet, "/nothing"); rec.Code != http.StatusNotFound {
		t.Errorf("GET /nothing: status = %d", rec.Code)
	}
}

// Every operation in the spec reaches a handler rather than the catch-all's
// 404 or a 405.
func TestSpecPathsAreServed(t *testing.T) {
	h := newServer(&fakeStore{}, time.Time{})
	for path, item := range walk(t, loadSpec(t), "paths").(map[string]any) {
		for method := range item.(map[string]any) {
			rec := get(t, h, strings.ToUpper(method), path)
			if rec.Code == http.StatusNotFound || rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("%s %s: status = %d", method, path, rec.Code)
			}
		}
	}
}

// The schemas list exactly the fields the Go types write, and require all of
// them: the API never leaves a field out.
func TestSpecSchemasMatchTypes(t *testing.T) {
	schemas := walk(t, loadSpec(t), "components", "schemas")
	tests := []struct {
		schema string
		typ    any
	}{
		{"PaymentList", paymentList{}},
		{"Payment", paymentBody{}},
		{"Amount", amountBody{}},
		{"ReceiptRef", receiptRef{}},
		{"ReceiptList", receiptList{}},
		{"Receipt", receiptBody{}},
		{"Error", errorBody{}},
	}
	for _, test := range tests {
		want := jsonFields(reflect.TypeOf(test.typ))
		props := walk(t, schemas, test.schema, "properties").(map[string]any)
		if got := slices.Sorted(maps.Keys(props)); !slices.Equal(got, want) {
			t.Errorf("%s properties = %v, Go fields = %v", test.schema, got, want)
		}
		var required []string
		for _, name := range walk(t, schemas, test.schema, "required").([]any) {
			required = append(required, name.(string))
		}
		if slices.Sort(required); !slices.Equal(required, want) {
			t.Errorf("%s required = %v, Go fields = %v", test.schema, required, want)
		}
	}
	detail := walk(t, schemas, "Error", "properties", "error", "properties").(map[string]any)
	if got, want := slices.Sorted(maps.Keys(detail)), jsonFields(reflect.TypeOf(errorDetail{})); !slices.Equal(got, want) {
		t.Errorf("Error.error properties = %v, Go fields = %v", got, want)
	}
}

// jsonFields lists the JSON names of a struct's fields, with the fields of an
// embedded struct in place of it.
func jsonFields(typ reflect.Type) []string {
	var names []string
	for i := range typ.NumField() {
		field := typ.Field(i)
		if field.Anonymous {
			names = append(names, jsonFields(field.Type)...)
			continue
		}
		name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

func TestSpecEnums(t *testing.T) {
	schemas := walk(t, loadSpec(t), "components", "schemas")
	enum := func(v any) []string {
		var out []string
		for _, s := range v.([]any) {
			out = append(out, s.(string))
		}
		return out
	}
	tests := []struct {
		name string
		got  any
		want []string
	}{
		{"Payment.status", walk(t, schemas, "Payment", "properties", "status", "enum"),
			[]string{store.Settled, store.Matched, store.Unmatched}},
		{"Receipt.state", walk(t, schemas, "Receipt", "properties", "state", "enum"),
			[]string{stateValid, stateInvalid}},
		{"Receipt.reason", walk(t, schemas, "Receipt", "properties", "reason", "oneOf").([]any)[0].(map[string]any)["enum"],
			[]string{store.NoTransfer, store.NotFromPayee, store.AmountMismatch, store.Duplicate, store.Late}},
	}
	for _, test := range tests {
		if got := enum(test.got); !slices.Equal(got, test.want) {
			t.Errorf("%s = %v, want %v", test.name, got, test.want)
		}
	}
}
