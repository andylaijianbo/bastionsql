package engine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// Invocation log pipeline: requests enqueue records without blocking, one
// worker batches them to the store, retries once, and records gaps for any
// records it loses so trend and grant views can mark windows incomplete.

func (s *ExecutionService) DroppedInvocations() uint64 {
	return s.droppedInvs.Load()
}

type invocationGap struct{ first, last time.Time }

func (s *ExecutionService) InvocationWriteStats() (failed, recovered, lost uint64) {
	return s.writeFailures.Load(), s.retriedInvs.Load(), s.lostInvs.Load()
}

// Merge lost timestamps without blocking the request path on metadata storage.
func (s *ExecutionService) rememberGap(env string, first, last time.Time) {
	s.gapMu.Lock()
	defer s.gapMu.Unlock()
	if s.pendingGaps == nil {
		s.pendingGaps = make(map[string]invocationGap)
	}
	prev, ok := s.pendingGaps[env]
	if ok && prev.first.Before(first) {
		first = prev.first
	}
	if ok && prev.last.After(last) {
		last = prev.last
	}
	s.pendingGaps[env] = invocationGap{first, last}
}

func (s *ExecutionService) persistGaps() {
	s.gapMu.Lock()
	pending := s.pendingGaps
	s.pendingGaps = nil
	s.gapErr = nil
	s.gapMu.Unlock()
	for env, gap := range pending {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		err := s.store.RecordInvocationGap(ctx, env, gap.first, gap.last)
		cancel()
		if err != nil {
			s.rememberGap(env, gap.first, gap.last)
			gapErr := fmt.Errorf("persist invocation gap for %s (%s to %s): %w", env, gap.first, gap.last, err)
			s.gapMu.Lock()
			s.gapErr = gapErr
			s.gapMu.Unlock()
			slog.Warn("Invocation gap pending", "error", gapErr)
		}
	}
}
func (s *ExecutionService) writeInvocationBatch(batch []store.InvocationRecord) {
	outstanding := batch
	for attempt := 0; attempt < 2; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		err := s.store.RecordInvocationsBatch(ctx, outstanding)
		cancel()
		if err == nil {
			if attempt > 0 {
				s.retriedInvs.Add(uint64(len(outstanding)))
			}
			return
		}
		s.writeFailures.Add(uint64(len(outstanding)))
		if attempt == 0 {
			time.Sleep(50 * time.Millisecond)
		}
	}
	s.lostInvs.Add(uint64(len(outstanding)))
	for _, r := range outstanding {
		s.rememberGap(r.Environment, r.CreatedAt, r.CreatedAt)
	}
}

// FlushInvocations bounds both queue admission and completion. The worker
// finishes accepted writes even if the caller stops waiting.
func (s *ExecutionService) FlushInvocations(ctx context.Context) error {
	if s.store == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	done := make(chan struct{})
	select {
	case s.flushReq <- done:
	case <-s.stopCh:
		return context.Canceled
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *ExecutionService) Close() error {
	var err error
	s.stopOnce.Do(func() {
		s.closed.Store(true)
		close(s.stopCh)
		s.workerWG.Wait()
		if s.catalog != nil {
			err = s.catalog.Close()
		}
	})
	s.workerWG.Wait()
	s.gapMu.Lock()
	gapErr := s.gapErr
	s.gapMu.Unlock()
	return errors.Join(err, gapErr)
}

func (s *ExecutionService) runInvocationFlusher() {
	defer s.workerWG.Done()
	const (
		maxBatch     = 128
		lingerWindow = 15 * time.Millisecond
	)
	batch := make([]store.InvocationRecord, 0, maxBatch)
	linger := time.NewTimer(lingerWindow)
	if !linger.Stop() {
		select {
		case <-linger.C:
		default:
		}
	}
	defer linger.Stop()
	armed := false
	disarm := func() {
		if !armed {
			return
		}
		if !linger.Stop() {
			select {
			case <-linger.C:
			default:
			}
		}
		armed = false
	}
	flush := func() {
		disarm()
		if len(batch) == 0 {
			return
		}
		s.writeInvocationBatch(batch)
		batch = batch[:0]
	}
	drain := func() {
		for len(batch) < maxBatch {
			select {
			case m := <-s.invCh:
				batch = append(batch, m)
			default:
				return
			}
		}
	}
	gapRetry := time.NewTicker(time.Second)
	defer gapRetry.Stop()
	for {
		select {
		case <-gapRetry.C:
			s.persistGaps()
		case rec := <-s.invCh:
			batch = append(batch, rec)
			drain()
			if len(batch) >= maxBatch {
				flush()
			} else if !armed {
				linger.Reset(lingerWindow)
				armed = true
			}
		case <-linger.C:
			armed = false
			drain()
			flush()
		case done := <-s.flushReq:
			// Only this goroutine consumes invCh. Snapshot its backlog so
			// newly arriving traffic cannot extend this flush indefinitely.
			for remaining := len(s.invCh); remaining > 0; remaining-- {
				batch = append(batch, <-s.invCh)
				if len(batch) == maxBatch {
					flush()
				}
			}
			flush()
			s.persistGaps()
			close(done)
		case <-s.stopCh:
			for len(s.invCh) > 0 || len(batch) > 0 {
				drain()
				flush()
			}
			s.persistGaps()
			return
		}
	}
}

func (s *ExecutionService) recordInvocation(consumerID, bindingID, apiID string, releaseNo int, env, channel, outcome, errorCode string, started time.Time, rowCount int, returnedFields []string, paramHash, traceID, agentSessionID string, responseBytes int64) {
	if s.store == nil || apiID == "" || s.closed.Load() {
		return
	}
	select {
	case s.invCh <- store.InvocationRecord{
		CreatedAt: time.Now().UTC(), ID: ids.New("inv_", 8), ConsumerID: consumerID, BindingID: bindingID,
		APIID: apiID, ReleaseNo: releaseNo, Environment: env, Channel: channel, Outcome: outcome, ErrorCode: errorCode,
		DurationMs: int(time.Since(started).Milliseconds()), RowCount: rowCount, ResponseBytes: responseBytes, AgentSessionID: agentSessionID, ReturnedFields: returnedFields, ParamHash: paramHash, TraceID: traceID,
	}:
	default:
		s.droppedInvs.Add(1)
		s.lostInvs.Add(1)
		now := time.Now().UTC()
		s.rememberGap(env, now, now)
	}
}
