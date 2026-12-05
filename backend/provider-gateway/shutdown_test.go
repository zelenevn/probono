package main

import (
	"bytes"
	"context"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

type steps struct {
	mu   sync.Mutex
	list []string
}

func (s *steps) add(step string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.list = append(s.list, step)
}

func (s *steps) get() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.list)
}

func TestShutdownStopsTheServerBeforeTheReceipts(t *testing.T) {
	var order steps
	started := make(chan struct{})
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		time.Sleep(200 * time.Millisecond)
		order.add("paid request done")
		w.Write([]byte("answer"))
	})}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go srv.Serve(ln)
	status := make(chan int, 1)
	go func() {
		resp, err := http.Get("http://" + ln.Addr().String() + "/")
		if err != nil {
			status <- 0
			return
		}
		resp.Body.Close()
		status <- resp.StatusCode
	}()
	<-started
	if err := shutdown(srv, 5*time.Second, func() { order.add("receipts stopped") }); err != nil {
		t.Fatal(err)
	}
	if got := order.get(); !slices.Equal(got, []string{"paid request done", "receipts stopped"}) {
		t.Errorf("order = %v", got)
	}
	if code := <-status; code != http.StatusOK {
		t.Errorf("in-flight request got %d", code)
	}
}

func TestStartWorkerWaitsForRun(t *testing.T) {
	var order steps
	stop := startWorker(slog.New(slog.DiscardHandler), func(ctx context.Context) {
		<-ctx.Done()
		time.Sleep(50 * time.Millisecond)
		order.add("final flush done")
	}, 5*time.Second, func() { order.add("ledger closed") }, func() { order.add("database closed") })
	stop()
	if got := order.get(); !slices.Equal(got, []string{"final flush done", "ledger closed", "database closed"}) {
		t.Errorf("order = %v", got)
	}
}

func TestStartWorkerIsBounded(t *testing.T) {
	var order steps
	var logs bytes.Buffer
	block := make(chan struct{})
	defer close(block)
	stop := startWorker(slog.New(slog.NewJSONHandler(&logs, nil)), func(context.Context) { <-block },
		100*time.Millisecond, func() { order.add("database closed") })
	started := time.Now()
	stop()
	if waited := time.Since(started); waited > 2*time.Second {
		t.Errorf("stop waited %s", waited)
	}
	if got := order.get(); !slices.Equal(got, []string{"database closed"}) {
		t.Errorf("order = %v", got)
	}
	if !strings.Contains(logs.String(), `"level":"ERROR"`) {
		t.Errorf("log = %s", logs.String())
	}
}
