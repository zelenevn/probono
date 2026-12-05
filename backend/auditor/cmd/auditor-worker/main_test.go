package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// database answers Ping as it is told.
type database struct{ err error }

func (d *database) Ping(context.Context) error { return d.err }

func TestHealth(t *testing.T) {
	db := &database{}
	srv := httptest.NewServer(health(db, "gpu-1"))
	defer srv.Close()
	get := func() (int, map[string]string) {
		resp, err := http.Get(srv.URL + "/healthz")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var body map[string]string
		json.NewDecoder(resp.Body).Decode(&body)
		return resp.StatusCode, body
	}
	if status, body := get(); status != http.StatusOK || body["status"] != "ok" || body["worker"] != "gpu-1" {
		t.Errorf("healthy = %d %v", status, body)
	}
	// A worker that cannot reach its queue is not healthy.
	db.err = errors.New("connection refused to postgres://auditor:secret@db")
	status, body := get()
	if status != http.StatusServiceUnavailable || body["status"] != "database_unavailable" {
		t.Errorf("without the database = %d %v", status, body)
	}
	for _, v := range body {
		if strings.Contains(v, "secret") {
			t.Errorf("the answer holds the database URL: %v", body)
		}
	}

	// The subcommand asks the same address, and says so when there is none.
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	if err := healthcheck("0.0.0.0:" + port); err == nil {
		t.Error("an unhealthy worker passed")
	}
	db.err = nil
	if err := healthcheck("0.0.0.0:" + port); err != nil {
		t.Errorf("healthy: %v", err)
	}
	if err := healthcheck(""); err == nil || !strings.Contains(err.Error(), "AUDITOR_WORKER_ADDR is not set") {
		t.Errorf("without an address: %v", err)
	}
	if err := healthcheck("not an address"); err == nil {
		t.Error("a bad address passed")
	}
}
