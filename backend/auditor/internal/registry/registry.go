// Package registry reads the file that names the models the auditor can
// re-run and the providers it scores.
package registry

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"sort"
)

// Model is one set of weights, known by the hash receipts carry. What a
// reference server calls it is the worker's business (WorkerModels).
type Model struct {
	// Name is the model name receipts carry.
	Name string `json:"name"`
}

// Provider is one provider the auditor scores.
type Provider struct {
	// Account is the Hedera account the provider is paid on.
	Account string `json:"account"`
}

// Registry is the file's content. It does not change after Load.
type Registry struct {
	Models    map[string]Model    `json:"models"`
	Providers map[string]Provider `json:"providers"`
}

// The shared schema's kinds: hash, account and agent name.
var (
	hashPattern    = regexp.MustCompile(`^[0-9a-f]{64}$`)
	accountPattern = regexp.MustCompile(`^0\.0\.[1-9][0-9]*$`)
	namePattern    = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+eth$`)
)

const (
	maxNameLength  = 80
	maxModelLength = 64
)

// PrivateModelHash is the modelHash of a receipt from the adapter to private
// (vendor) models: 64 zeros, since there are no weights to hash. Such calls
// are never audited, and it is never a registered model.
const PrivateModelHash = "0000000000000000000000000000000000000000000000000000000000000000"

// Load reads and checks the file. Every problem is reported, not only the
// first.
func Load(path string) (*Registry, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("registry: %w", err)
	}
	r, err := Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("registry %s: %w", path, err)
	}
	return r, nil
}

func Parse(raw []byte) (*Registry, error) {
	var r Registry
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&r); err != nil {
		return nil, fmt.Errorf("not the expected JSON: %w", err)
	}
	if decoder.More() {
		return nil, errors.New("data after the JSON object")
	}
	var errs []error
	if r.Models == nil {
		errs = append(errs, errors.New("models is missing"))
	}
	if r.Providers == nil {
		errs = append(errs, errors.New("providers is missing"))
	}
	for _, hash := range sorted(r.Models) {
		model := r.Models[hash]
		if !hashPattern.MatchString(hash) {
			errs = append(errs, fmt.Errorf("model %q: the key must be 64 lowercase hex characters", hash))
		}
		if hash == PrivateModelHash {
			errs = append(errs, errors.New("model 64 zeros: the all-zero hash marks receipts of private (vendor) models, which are never audited; register the real hash of the open model's weights"))
		}
		if model.Name == "" || len([]rune(model.Name)) > maxModelLength {
			errs = append(errs, fmt.Errorf("model %q: name must have 1 to %d characters", hash, maxModelLength))
		}
	}
	accounts := make(map[string]string)
	for _, name := range sorted(r.Providers) {
		provider := r.Providers[name]
		if len(name) > maxNameLength || !namePattern.MatchString(name) {
			errs = append(errs, fmt.Errorf("provider %q: the key must be a lowercase ENS name ending in .eth, at most %d characters", name, maxNameLength))
		}
		if !accountPattern.MatchString(provider.Account) {
			errs = append(errs, fmt.Errorf("provider %q: account must look like 0.0.1234", name))
			continue
		}
		// Two names on one account would let one provider carry two scores.
		if other, taken := accounts[provider.Account]; taken {
			errs = append(errs, fmt.Errorf("provider %q: account %s is already %q", name, provider.Account, other))
		}
		accounts[provider.Account] = name
	}
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	return &r, nil
}

// ModelHashes lists the model hashes in order.
func (r *Registry) ModelHashes() []string {
	return sorted(r.Models)
}

// Accounts maps every provider to its account.
func (r *Registry) Accounts() map[string]string {
	accounts := make(map[string]string, len(r.Providers))
	for name, provider := range r.Providers {
		accounts[name] = provider.Account
	}
	return accounts
}

// ProviderNames lists the providers in name order.
func (r *Registry) ProviderNames() []string {
	return sorted(r.Providers)
}

func sorted[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

// WorkerModel is one model a worker's reference server has.
type WorkerModel struct {
	// Reference is the model name sent to the reference server.
	Reference string `json:"reference"`
}

// LoadWorkerModels reads a worker's models file: the model hashes its
// reference server can run and what each is called there. It returns the
// reference name by hash. Every problem is reported, not only the first.
func LoadWorkerModels(path string) (map[string]string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("models file: %w", err)
	}
	models, err := ParseWorkerModels(raw)
	if err != nil {
		return nil, fmt.Errorf("models file %s: %w", path, err)
	}
	return models, nil
}

func ParseWorkerModels(raw []byte) (map[string]string, error) {
	var file map[string]WorkerModel
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&file); err != nil {
		return nil, fmt.Errorf("not the expected JSON: %w", err)
	}
	if decoder.More() {
		return nil, errors.New("data after the JSON object")
	}
	if len(file) == 0 {
		return nil, errors.New("it lists no model: the worker would have nothing to do")
	}
	var errs []error
	models := make(map[string]string, len(file))
	for _, hash := range sorted(file) {
		if !hashPattern.MatchString(hash) {
			errs = append(errs, fmt.Errorf("model %q: the key must be 64 lowercase hex characters", hash))
		}
		if hash == PrivateModelHash {
			errs = append(errs, errors.New("model 64 zeros: the all-zero hash marks receipts of private (vendor) models, which are never audited"))
		}
		if file[hash].Reference == "" {
			errs = append(errs, fmt.Errorf("model %q: reference is missing", hash))
		}
		models[hash] = file[hash].Reference
	}
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	return models, nil
}
