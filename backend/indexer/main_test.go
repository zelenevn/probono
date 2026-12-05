package main

import (
	"bytes"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zelenevn/probono/backend/indexer/internal/config"
)

func TestHealthcheck(t *testing.T) {
	var status int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			t.Errorf("path = %q", r.URL.Path)
		}
		w.WriteHeader(status)
	}))
	defer srv.Close()
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())

	status = http.StatusOK
	if err := healthcheck(srv.Listener.Addr().String()); err != nil {
		t.Errorf("healthy: %v", err)
	}
	// The container listens on every interface and is asked on the loopback.
	if err := healthcheck("0.0.0.0:" + port); err != nil {
		t.Errorf("0.0.0.0: %v", err)
	}
	if err := healthcheck(":" + port); err != nil {
		t.Errorf("no host: %v", err)
	}

	status = http.StatusServiceUnavailable
	if err := healthcheck(srv.Listener.Addr().String()); err == nil {
		t.Error("an error status passed")
	}
	if err := healthcheck("not an address"); err == nil {
		t.Error("a bad address passed")
	}

	// Nothing listens on a port just closed.
	closed, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := closed.Addr().String()
	closed.Close()
	if err := healthcheck(addr); err == nil {
		t.Error("a closed port passed")
	}
}

// A deployment that still sets a retired setting starts: the config loads,
// and the log warns that the setting is no longer read.
func TestWarnRetired(t *testing.T) {
	env := map[string]string{
		"INDEXER_DATABASE_URL":     "postgres://indexer@localhost:5432/indexer",
		"INDEXER_OPERATOR_ACCOUNT": "0.0.11700642",
		"INDEXER_ESCROW_ACCOUNT":   "0.0.11669075",
	}
	getenv := func(key string) string { return env[key] }
	var b bytes.Buffer
	log := slog.New(slog.NewTextHandler(&b, nil))

	warnRetired(log, getenv)
	if want := `level=WARN msg="setting no longer read" setting=INDEXER_ESCROW_ACCOUNT`; !strings.Contains(b.String(), want) {
		t.Errorf("log does not say %s:\n%s", want, &b)
	}
	if _, err := config.Load(getenv); err != nil {
		t.Errorf("config: %v", err)
	}

	b.Reset()
	env["INDEXER_ESCROW_ACCOUNT"] = " "
	warnRetired(log, getenv)
	if b.Len() != 0 {
		t.Errorf("a setting that is not set was warned about:\n%s", &b)
	}
}
