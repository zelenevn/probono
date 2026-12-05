package server

import (
	"encoding/json"
	"maps"
	"net/http"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/indexer/internal/grant"
	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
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
// 404 or a 405, and answers with a status it lists. A path parameter takes
// the spec's example; the store is empty, so a grant is unknown_grant, a 404
// of the endpoint's own.
func TestSpecPathsAreServed(t *testing.T) {
	spec := loadSpec(t)
	h := newServer(&fakeStore{}, time.Time{})
	for path, item := range walk(t, spec, "paths").(map[string]any) {
		for method, op := range item.(map[string]any) {
			target := path
			for _, param := range parameters(t, spec, op) {
				if param["in"] == "path" {
					example := walk(t, param, "schema", "examples").([]any)[0].(string)
					target = strings.ReplaceAll(target, "{"+param["name"].(string)+"}", example)
				}
			}
			if strings.ContainsAny(target, "{}") {
				t.Fatalf("%s %s: a path parameter has no example", method, path)
			}
			rec := get(t, h, strings.ToUpper(method), target)
			if rec.Code == http.StatusMethodNotAllowed || rec.Code == http.StatusNotFound && errorCode(t, rec) == "not_found" {
				t.Errorf("%s %s: status = %d", method, target, rec.Code)
			}
			if walk(t, op, "responses", strconv.Itoa(rec.Code)) == nil {
				t.Errorf("%s %s: status %d is not in the spec", method, target, rec.Code)
			}
		}
	}
}

// parameters lists the parameters of an operation, with a reference to
// components/parameters replaced by what it refers to.
func parameters(t *testing.T, spec map[string]any, op any) []map[string]any {
	t.Helper()
	list, _ := walk(t, op, "parameters").([]any)
	var params []map[string]any
	for _, p := range list {
		param := p.(map[string]any)
		if ref, ok := param["$ref"].(string); ok {
			name, found := strings.CutPrefix(ref, "#/components/parameters/")
			if !found {
				t.Fatalf("parameter reference %q", ref)
			}
			param = walk(t, spec, "components", "parameters", name).(map[string]any)
		}
		params = append(params, param)
	}
	return params
}

// specErrorCodes are the error codes the spec lists.
func specErrorCodes(t *testing.T) []string {
	t.Helper()
	var codes []string
	for _, code := range walk(t, loadSpec(t), "components", "schemas", "Error", "properties", "error", "properties", "code", "enum").([]any) {
		codes = append(codes, code.(string))
	}
	return codes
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
		{"PaymentAnswer", paymentAnswer{}},
		{"Payment", paymentBody{}},
		{"Amount", amountBody{}},
		{"ReceiptRef", receiptRef{}},
		{"ReceiptList", receiptList{}},
		{"Receipt", receiptBody{}},
		{"GrantList", grantList{}},
		{"GrantAnswer", grantAnswer{}},
		{"Grant", grantBody{}},
		{"PlanLine", planLineBody{}},
		{"RequestRef", requestRef{}},
		{"AccountCreation", accountCreation{}},
		{"NoticeRef", noticeRef{}},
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

// The spec states a transaction ID as the server checks it: its pattern takes
// what the server looks up and refuses what the server refuses.
func TestSpecTxID(t *testing.T) {
	pattern := regexp.MustCompile(walk(t, loadSpec(t), "components", "parameters", "txId", "schema", "pattern").(string))
	for _, id := range []string{"0.0.7162784-1796375119-497923059", "0.0.7162784-0001796375119-497923059",
		"1.2.3-0-000000001", "0.0.7162784@1796375119.497923059", "0.0.7162784-1796375119-49792305",
		"0.0.07162784-1796375119-497923059", "0.0.7162784-12345678901234567890-497923059", "7", ""} {
		if _, ok := mirror.TxID(id); ok != pattern.MatchString(id) {
			t.Errorf("%q: the server takes it: %v, the spec: %v", id, ok, pattern.MatchString(id))
		}
	}
}

// The spec states a grant ID as the server checks it, in the path, in the
// filter of /payments and in an answer.
func TestSpecGrantID(t *testing.T) {
	spec := loadSpec(t)
	for name, got := range map[string]any{
		"parameters.grantId":       walk(t, spec, "components", "parameters", "grantId", "schema", "pattern"),
		"parameters.grantIdFilter": walk(t, spec, "components", "parameters", "grantIdFilter", "schema", "pattern"),
		"Grant.grantId":            walk(t, spec, "components", "schemas", "Grant", "properties", "grantId", "pattern"),
		"Payment.grantId":          walk(t, spec, "components", "schemas", "Payment", "properties", "grantId", "pattern"),
	} {
		if got != grant.IDPattern {
			t.Errorf("%s pattern = %v, want %s", name, got, grant.IDPattern)
		}
	}
	// The filter is the query parameter the server reads.
	filter := walk(t, spec, "components", "parameters", "grantIdFilter").(map[string]any)
	if filter["name"] != "grantId" || filter["in"] != "query" {
		t.Errorf("grantIdFilter is %v in %v, want grantId in query", filter["name"], filter["in"])
	}
}
