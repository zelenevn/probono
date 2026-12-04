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
	h := newTestServer(t, &fakeVendor{})
	tests := []struct {
		path, contentType, contains string
	}{
		{"/openapi.json", "application/json", `"openapi": "3.1.0"`},
		{"/docs", "text/html; charset=utf-8", `url: "openapi.json"`},
	}
	for _, tt := range tests {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tt.path, nil))
		if rec.Code != http.StatusOK {
			t.Errorf("%s: status = %d", tt.path, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); ct != tt.contentType {
			t.Errorf("%s: Content-Type = %q", tt.path, ct)
		}
		if !strings.Contains(rec.Body.String(), tt.contains) {
			t.Errorf("%s: body does not contain %q", tt.path, tt.contains)
		}
	}
}

// TestSpecPathsAreServed checks that every operation in the spec reaches a
// handler rather than the mux's 404 or 405.
func TestSpecPathsAreServed(t *testing.T) {
	h := newTestServer(t, &fakeVendor{})
	for path, item := range get(t, loadSpec(t), "paths").(map[string]any) {
		for method := range item.(map[string]any) {
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(strings.ToUpper(method), path, strings.NewReader("{}")))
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
		{"ChatRequest", chatRequest{}},
		{"Message", chatMessage{}},
		{"ChatCompletion", chatResponse{}},
		{"Choice", chatChoice{}},
		{"Usage", chatUsage{}},
		{"ModelList", modelList{}},
		{"Model", modelEntry{}},
	}
	for _, tt := range tests {
		props := get(t, schemas, tt.schema, "properties").(map[string]any)
		got := slices.Sorted(maps.Keys(props))
		want := jsonFields(tt.typ)
		if !slices.Equal(got, want) {
			t.Errorf("%s properties = %v, Go fields = %v", tt.schema, got, want)
		}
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

func TestSpecErrorCodes(t *testing.T) {
	enum := get(t, loadSpec(t), "components", "schemas", "Error", "properties", "error", "properties", "code", "enum").([]any)
	var got []string
	for _, c := range enum {
		got = append(got, c.(string))
	}
	want := []string{codeInvalidRequest, codeUnauthorized, codeUpstreamRejected, codeUpstreamRateLimited, codeUpstreamTimeout, codeUpstreamUnavailable}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Errorf("spec error codes = %v, server codes = %v", got, want)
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
