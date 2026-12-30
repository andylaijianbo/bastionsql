package engine

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type flushStore struct {
	store.Store
	writes chan string
	resume chan struct{}
}

func (s *flushStore) RecordInvocationsBatch(ctx context.Context, batch []store.InvocationRecord) error {
	s.writes <- batch[0].ID
	select {
	case <-s.resume:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestFlushCancellation(t *testing.T) {
	s := &ExecutionService{flushReq: make(chan chan struct{}), stopCh: make(chan struct{}), store: &flushStore{}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- s.FlushInvocations(ctx) }()
	select {
	case done := <-s.flushReq:
		defer close(done)
	case <-time.After(time.Second):
		t.Fatal("flush not submitted")
	}
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("flush error: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("caller still waiting after cancellation")
	}
	if err := s.FlushInvocations(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled admission: %v", err)
	}
}

func TestFlushLeavesLaterWritesForNextBatch(t *testing.T) {
	// Keep the batch linger timer from firing during a scheduler pause.
	synctest.Test(t, checkFlushSnapshot)
}

func checkFlushSnapshot(t *testing.T) {
	st := &flushStore{writes: make(chan string, 4), resume: make(chan struct{}, 2)}
	s := &ExecutionService{store: st, invCh: make(chan store.InvocationRecord, 2), flushReq: make(chan chan struct{}), stopCh: make(chan struct{})}
	s.workerWG.Add(1)
	go s.runInvocationFlusher()
	defer func() { close(st.resume); _ = s.Close() }()
	s.invCh <- store.InvocationRecord{ID: "first"}
	done := make(chan struct{})
	select {
	case s.flushReq <- done:
	case <-time.After(time.Second):
		t.Fatal("flush not accepted")
	}
	select {
	case <-st.writes:
	case <-time.After(time.Second):
		t.Fatal("first write not started")
	}
	s.invCh <- store.InvocationRecord{ID: "later"}
	st.resume <- struct{}{}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("flush waited for a later write")
	}
	st.resume <- struct{}{}
	if err := s.FlushInvocations(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case id := <-st.writes:
		if id != "later" {
			t.Fatalf("unexpected write %q", id)
		}
	default:
		t.Fatal("later write lost")
	}
}
