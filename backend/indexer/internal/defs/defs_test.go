package defs

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// schemas is the folder of the shared schemas.
const schemas = "../../../../packages/shared/schemas"

// schema is the part of a JSON Schema the definitions here are checked by.
type schema struct {
	Pattern    string             `json:"pattern"`
	MinLength  *int               `json:"minLength"`
	MaxLength  *int               `json:"maxLength"`
	Minimum    *int64             `json:"minimum"`
	Maximum    *int64             `json:"maximum"`
	Properties map[string]*schema `json:"properties"`
	Items      *schema            `json:"items"`
}

func readSchema(t *testing.T, path string) map[string]*schema {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(schemas, path))
	if err != nil {
		t.Skipf("shared schemas are not here (the indexer was copied out of the repo): %v", err)
	}
	var file struct {
		Defs       map[string]*schema `json:"$defs"`
		Properties map[string]*schema `json:"properties"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if file.Defs != nil {
		return file.Defs
	}
	return file.Properties
}

// The definitions here are defs.json's: a change there fails this test until
// it is made here too, for every reader at once.
func TestDefinitionsAreTheSchemas(t *testing.T) {
	defs := readSchema(t, "defs.json")
	patterns := map[string]string{
		"id":        IDPattern,
		"agentName": namePattern.String(),
		"account":   accountPattern.String(),
		"amount":    amountPattern.String(),
		"hash":      hashPattern.String(),
		"txId":      txIDPattern.String(),
	}
	for name, want := range patterns {
		if def := defs[name]; def == nil || def.Pattern != want {
			t.Errorf("%s: defs.json has %+v, here the pattern is %s", name, def, want)
		}
	}
	if def := defs["agentName"]; def == nil || def.MaxLength == nil || *def.MaxLength != maxNameLength {
		t.Errorf("agentName: defs.json has %+v, here the limit is %d", def, maxNameLength)
	}
	if def := defs["uri"]; def == nil || def.MinLength == nil || *def.MinLength != 1 ||
		def.MaxLength == nil || *def.MaxLength != MaxURILength {
		t.Errorf("uri: defs.json has %+v, here it is 1 to %d", def, MaxURILength)
	}
	for _, name := range []string{"time", "count"} {
		if def := defs[name]; def == nil || def.Minimum == nil || *def.Minimum != 0 || def.Maximum == nil || *def.Maximum != MaxInteger {
			t.Errorf("%s: defs.json has %+v, here it is 0 to %d", name, def, int64(MaxInteger))
		}
	}

	// A model name is not in defs.json; each message that has one sets it.
	var planModel *schema
	if plan := readSchema(t, "messages/grant.request.json")["plan"]; plan != nil && plan.Items != nil {
		planModel = plan.Items.Properties["model"]
	}
	models := map[string]*schema{
		"usage.receipt": readSchema(t, "messages/usage.receipt.json")["model"],
		"grant.request": planModel,
	}
	for message, model := range models {
		if model == nil || model.MinLength == nil || *model.MinLength != 1 || model.MaxLength == nil || *model.MaxLength != MaxModelLength {
			t.Errorf("model of %s: the schema has %+v, here it is 1 to %d", message, model, MaxModelLength)
		}
	}
}

func TestSplitTxID(t *testing.T) {
	account, seconds, nanos, ok := SplitTxID("0.0.7162784-0001796402565-237310203")
	if !ok || account != "0.0.7162784" || seconds != "0001796402565" || nanos != "237310203" {
		t.Errorf("SplitTxID = %q, %q, %q, %v", account, seconds, nanos, ok)
	}
	for _, id := range []string{"", "0.0.7162784@1796402565.237310203", "0.0.7162784-1796402565-23731020", "0.1.7162784-1796402565-237310203"} {
		if _, _, _, ok := SplitTxID(id); ok {
			t.Errorf("%q was split", id)
		}
	}
}
