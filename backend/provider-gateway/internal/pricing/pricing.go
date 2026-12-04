// Package pricing reads the price table and prices a request by its output
// limit.
package pricing

import "errors"

var (
	ErrUnknownModel = errors.New("model is not sold")
	ErrTooLarge     = errors.New("output limit is above the top tier")
	ErrMultiple     = errors.New("n above 1 is not supported")
)

var errNotImplemented = errors.New("not implemented")

// Request is what the gateway reads from a chat completions body.
type Request struct {
	Model    string
	Limit    int64 // output limit; 0 when the request sets none
	HasLimit bool
	Stream   bool
	N        int64 // 1 when absent
}

type Quote struct {
	Amount string // smallest units of the asset
	Limit  int64  // the tier's output limit
	Body   []byte // the body to forward; differs from the input only if a limit was added
}

type Table struct{}

// Load reads the price file.
// TODO: prices will come from the manifest or a provider tool.
func Load(path string) (Table, error) {
	return Table{}, errNotImplemented
}

// Inspect reads model, the output limit, stream and n from a request body.
func Inspect(body []byte) (Request, error) {
	return Request{}, errNotImplemented
}

// Sells reports whether the table has a price for model.
func (t Table) Sells(model string) bool {
	return false
}

// Quote prices req. body is the request body req was read from.
func (t Table) Quote(req Request, body []byte) (Quote, error) {
	return Quote{}, errNotImplemented
}
