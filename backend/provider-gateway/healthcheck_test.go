package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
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
