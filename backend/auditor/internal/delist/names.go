package delist

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

// NamesFile sets a provider's status to "delisted" in the policy signer's
// stand-in name file (backend/policy-signer/src/provider-resolver.ts):
//
//	{ "block": 1, "providers": { "<name>": { "account": "0.0.1", "status": "active" } } }
//
// The file is replaced atomically, by a temporary file next to it and a
// rename, so the directory must be writable. Every other field keeps its
// value; the file is written again with two-space indentation and its
// objects' keys in alphabetical order.
type NamesFile struct {
	Path string

	mu sync.Mutex
}

func (*NamesFile) Name() string { return "names-file" }

// Delist implements Delister. A provider the file does not list has nothing
// to delist: the signer already refuses a name it cannot resolve.
func (n *NamesFile) Delist(_ context.Context, provider string) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	info, err := os.Stat(n.Path)
	if err != nil {
		return fmt.Errorf("names file: %w", err)
	}
	raw, err := os.ReadFile(n.Path)
	if err != nil {
		return fmt.Errorf("names file: %w", err)
	}
	var document map[string]json.RawMessage
	if err := json.Unmarshal(raw, &document); err != nil || document == nil {
		return errors.New("names file: not a JSON object")
	}
	var providers map[string]json.RawMessage
	if err := json.Unmarshal(document["providers"], &providers); err != nil || providers == nil {
		return errors.New("names file: providers is not an object")
	}
	if _, listed := providers[provider]; !listed {
		return nil
	}
	var entry map[string]json.RawMessage
	if err := json.Unmarshal(providers[provider], &entry); err != nil || entry == nil {
		return fmt.Errorf("names file: %s is not an object", provider)
	}
	const delisted = `"delisted"`
	if string(entry["status"]) == delisted {
		return nil
	}
	entry["status"] = json.RawMessage(delisted)
	if providers[provider], err = encode(entry, ""); err != nil {
		return fmt.Errorf("names file: %w", err)
	}
	if document["providers"], err = encode(providers, ""); err != nil {
		return fmt.Errorf("names file: %w", err)
	}
	out, err := encode(document, "  ")
	if err != nil {
		return fmt.Errorf("names file: %w", err)
	}
	if err := writeFile(n.Path, out, info.Mode().Perm()); err != nil {
		return fmt.Errorf("names file: %w", err)
	}
	return nil
}

// encode is json.Marshal without the HTML escapes, so names and URLs keep
// their characters: no \u003c for <.
func encode(v any, indent string) ([]byte, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", indent)
	if err := encoder.Encode(v); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// writeFile replaces a file atomically: it writes a temporary file next to
// it, syncs it and renames it over the target.
func writeFile(path string, data []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(data)
	if err == nil {
		err = tmp.Chmod(mode)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
