package shared

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

func TestLoadConfigMatchesTheFile(t *testing.T) {
	loaded, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile("config/probono.json")
	if err != nil {
		t.Fatal(err)
	}
	var fromFile Config
	if err := json.Unmarshal(raw, &fromFile); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(loaded, fromFile) {
		t.Fatalf("got %+v, want %+v", loaded, fromFile)
	}
	if loaded.Network != "testnet" || loaded.USDC.TokenID != "0.0.429274" || loaded.USDC.Decimals != 6 {
		t.Fatalf("unexpected settled facts: %+v", loaded)
	}
	if loaded.Facilitator.FeePayer != "0.0.7162784" || loaded.MirrorNodeURL != "https://testnet.mirrornode.hedera.com" {
		t.Fatalf("unexpected settled facts: %+v", loaded)
	}
	if loaded.Topics.Requests.Memo != "probono:requests:v1" || loaded.Topics.Receipts.Memo != "probono:receipts:v1" {
		t.Fatalf("unexpected memos: %+v", loaded.Topics)
	}
	if loaded.ENS.ChainID != 11155111 || loaded.ENS.Parent != "probono.eth" || loaded.ENS.IndexKey != "agent-index" {
		t.Fatalf("unexpected ens config: %+v", loaded.ENS)
	}
	if !reflect.DeepEqual(loaded.ENS.Namespaces, []string{"labs", "donors", "providers"}) {
		t.Fatalf("unexpected ens namespaces: %+v", loaded.ENS.Namespaces)
	}
}
