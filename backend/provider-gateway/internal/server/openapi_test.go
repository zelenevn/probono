package server

import (
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/upstream"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/x402"
)

func loadSpec(t *testing.T) map[string]any {
	t.Helper()
	var spec map[string]any
	if err := json.Unmarshal(openAPISpec, &spec); err != nil {
		t.Fatalf("openapi.json: %v", err)
	}
	return spec
}

// get walks nested JSON objects by key.
func get(t *testing.T, v any, keys ...string) any {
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
	r := newRig(t)
	tests := []struct {
		path, contentType, contains string
	}{
		{"/openapi.json", "application/json", `"openapi": "3.1.0"`},
		{"/docs", "text/html; charset=utf-8", `url: "openapi.json"`},
	}
	for _, tt := range tests {
		rec := r.get(tt.path)
		if rec.Code != http.StatusOK {
			t.Errorf("%s: status = %d", tt.path, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); ct != tt.contentType {
			t.Errorf("%s: Content-Type = %q", tt.path, ct)
		}
		if !strings.Contains(rec.Body.String(), tt.contains) {
			t.Errorf("%s: body does not contain %q", tt.path, tt.contains)
		}
		rec = httptest.NewRecorder()
		r.h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, tt.path, nil))
		wantError(t, rec, http.StatusMethodNotAllowed, codeMethodNotAllowed)
	}
	// The docs are free and call nothing.
	r.wantCalls(0, 0, 0, 0)
}

// TestSpecPathsAreServed checks that every operation in the spec reaches a
// handler rather than the catch-all's 404 or a 405.
func TestSpecPathsAreServed(t *testing.T) {
	r := newRig(t)
	for path, item := range get(t, loadSpec(t), "paths").(map[string]any) {
		for method := range item.(map[string]any) {
			rec := httptest.NewRecorder()
			r.h.ServeHTTP(rec, httptest.NewRequest(strings.ToUpper(method), path, strings.NewReader("{}")))
			if rec.Code == http.StatusNotFound || rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("%s %s: status = %d", method, path, rec.Code)
			}
		}
	}
}

func TestSpecSchemasMatchTypes(t *testing.T) {
	schemas := get(t, loadSpec(t), "components", "schemas")
	tests := []struct {
		schema string
		typ    any
	}{
		{"ModelList", modelList{}},
		{"Model", upstream.Model{}},
		{"PaymentRequired", x402.Required{}},
		{"Resource", x402.Resource{}},
		{"PaymentRequirements", x402.Requirements{}},
		{"Error", errorBody{}},
	}
	for _, tt := range tests {
		props := get(t, schemas, tt.schema, "properties").(map[string]any)
		got := slices.Sorted(maps.Keys(props))
		want := jsonFields(tt.typ)
		if !slices.Equal(got, want) {
			t.Errorf("%s properties = %v, Go fields = %v", tt.schema, got, want)
		}
	}
	detail := get(t, schemas, "Error", "properties", "error", "properties").(map[string]any)
	if got, want := slices.Sorted(maps.Keys(detail)), jsonFields(errorDetail{}); !slices.Equal(got, want) {
		t.Errorf("Error.error properties = %v, Go fields = %v", got, want)
	}
}

func jsonFields(v any) []string {
	var names []string
	typ := reflect.TypeOf(v)
	for i := range typ.NumField() {
		name, _, _ := strings.Cut(typ.Field(i).Tag.Get("json"), ",")
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

func TestSpecEnums(t *testing.T) {
	schemas := get(t, loadSpec(t), "components", "schemas")
	tests := []struct {
		name string
		enum any
		want []string
	}{
		{"error codes", get(t, schemas, "Error", "properties", "error", "properties", "code", "enum"), []string{
			codeInvalidRequest, codeBodyTooLarge, codeModelNotFound, codeNotFound, codeMethodNotAllowed,
			codePaymentReplayed, codeFacilitatorUnavailable, codeSettlementFailed, codeTransactionRejected,
			codePaymentUnconfirmed, codeUpstreamUnavailable, codeUpstreamTimeout, codeOverloaded, codeInternal,
		}},
		{"error types", get(t, schemas, "Error", "properties", "error", "properties", "type", "enum"), []string{
			typeInvalidRequest, typeNotFound, typeAPI,
		}},
		{"402 reasons", get(t, schemas, "PaymentRequired", "properties", "error", "enum"), []string{
			reasonPaymentRequired, reasonInvalidPayment, reasonMismatch, reasonVerifyRejected, reasonSettleRejected,
		}},
	}
	for _, tt := range tests {
		var got []string
		for _, v := range tt.enum.([]any) {
			got = append(got, v.(string))
		}
		slices.Sort(got)
		slices.Sort(tt.want)
		if !slices.Equal(got, tt.want) {
			t.Errorf("spec %s = %v, server = %v", tt.name, got, tt.want)
		}
	}
}

func TestSpecRefsResolve(t *testing.T) {
	spec := loadSpec(t)
	schemas := get(t, spec, "components", "schemas").(map[string]any)
	var walk func(v any)
	walk = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			if ref, ok := v["$ref"].(string); ok {
				name, found := strings.CutPrefix(ref, "#/components/schemas/")
				if _, exists := schemas[name]; !found || !exists {
					t.Errorf("unresolved $ref %q", ref)
				}
			}
			for _, child := range v {
				walk(child)
			}
		case []any:
			for _, child := range v {
				walk(child)
			}
		}
	}
	walk(spec)
}
