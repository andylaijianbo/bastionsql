package executor_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func upstreamCall(url string) executor.ExecutionContext {
	return executor.ExecutionContext{
		Mode:       "consume",
		Definition: &contract.APIDefinition{API: contract.APIMeta{Method: http.MethodGet, Upstream: &contract.UpstreamConfig{URL: url}}},
	}
}

// Five caller cancellations against a slow upstream must not trip the shared
// circuit: the sixth, healthy call still reaches the upstream.
func TestHTTPUpstreamCallerCancellationDoesNotTripCircuit(t *testing.T) {
	var arrived atomic.Int32
	reached := make(chan struct{}, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow" {
			arrived.Add(1)
			reached <- struct{}{}
			<-r.Context().Done()
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"ok":true}]`))
	}))
	defer srv.Close()
	up := executor.NewHTTPUpstreamExecutor(datasource.NewNetGuard([]string{"127.0.0.1"}, false))

	for i := 0; i < 5; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		go func() { <-reached; cancel() }()
		_, err := up.Execute(ctx, upstreamCall(srv.URL+"/slow"))
		cancel()
		be, ok := berr.AsBastionError(err)
		if !ok || be.Code == berr.CodeTimeout || be.Code == berr.CodeDatasourceUnavailable || !strings.Contains(be.Message, "canceled") {
			t.Fatalf("call %d: want a caller-cancellation error, got %v", i+1, err)
		}
	}
	if n := arrived.Load(); n != 5 {
		t.Fatalf("want 5 slow requests at the upstream, got %d", n)
	}
	out, err := up.Execute(context.Background(), upstreamCall(srv.URL+"/ok"))
	if err != nil || out.RowCount != 1 {
		t.Fatalf("healthy call after cancellations: rows=%d err=%v (circuit must stay closed)", out.RowCount, err)
	}
}

// Real upstream failures still open the circuit.
func TestHTTPUpstreamServerErrorsStillTripCircuit(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer srv.Close()
	up := executor.NewHTTPUpstreamExecutor(datasource.NewNetGuard([]string{"127.0.0.1"}, false))
	for i := 0; i < 5; i++ {
		if _, err := up.Execute(context.Background(), upstreamCall(srv.URL)); err == nil {
			t.Fatalf("call %d: want an error for HTTP 502", i+1)
		}
	}
	_, err := up.Execute(context.Background(), upstreamCall(srv.URL))
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeDatasourceUnavailable || !strings.Contains(be.Message, "Circuit breaker open") {
		t.Fatalf("want the circuit open after 5 failures, got %v", err)
	}
	if n := calls.Load(); n != 5 {
		t.Fatalf("the open circuit must not reach the upstream: %d calls", n)
	}
}

// A refused connection also counts as a failure.
func TestHTTPUpstreamConnectionRefusedTripsCircuit(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	up := executor.NewHTTPUpstreamExecutor(datasource.NewNetGuard([]string{"127.0.0.1"}, false))
	for i := 0; i < 5; i++ {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, err := up.Execute(ctx, upstreamCall(url))
		cancel()
		if err == nil {
			t.Fatalf("call %d: want a connection error", i+1)
		}
	}
	_, err := up.Execute(context.Background(), upstreamCall(url))
	if be, ok := berr.AsBastionError(err); !ok || !strings.Contains(be.Message, "Circuit breaker open") {
		t.Fatalf("want the circuit open after 5 refused connections, got %v", err)
	}
}
