package governance

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// WebhookMaxAttempts is the number of delivery attempts made for an event or
// a test delivery before it is recorded as failed.
const WebhookMaxAttempts = 3

const (
	webhookLeaseTTL           = 2 * time.Minute
	webhookOutboxPollInterval = time.Second
)

// WebhookDispatcher delivers control-plane domain events asynchronously to subscribed HMAC-signed webhook endpoints.
type WebhookDispatcher struct {
	// owner identifies this process in cross-replica delivery leases.
	owner           string
	store           store.Store
	client          *http.Client
	validateURL     func(string) error
	ch              chan store.DomainEvent
	wakeupCh        chan struct{}
	pollInterval    time.Duration
	stopCh          chan struct{}
	stopOnce        sync.Once
	closed          atomic.Bool
	dropped         atomic.Uint64
	lastDropWarning atomic.Int64
	cancelSub       context.CancelFunc
	wg              sync.WaitGroup
	hookMu          sync.RWMutex
	hooks           []store.WebhookRecord
	hooksLoaded     bool
	hooksSeq        uint64
	hooksAt         time.Time
	baseURL         string
}

// WebhookHost returns the host to check against the outbound policy, or an
// empty string for an invalid target. Both registration and delivery check it.
func WebhookHost(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	return u.Hostname()
}

func NewWebhookDispatcher(st store.Store, client *http.Client, validateURL func(string) error) *WebhookDispatcher {
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Second}
	}
	d := &WebhookDispatcher{
		store:        st,
		client:       client,
		validateURL:  validateURL,
		owner:        ids.New("inst_", 16),
		ch:           make(chan store.DomainEvent, 256),
		wakeupCh:     make(chan struct{}, 1),
		pollInterval: webhookOutboxPollInterval,
		stopCh:       make(chan struct{}),
	}
	for i := 0; i < 2; i++ {
		d.wg.Add(1)
		go d.worker()
	}
	if st != nil && st.EventBus() != nil {
		subCtx, cancel := context.WithCancel(context.Background())
		if ch, err := st.EventBus().Subscribe(subCtx); err == nil && ch != nil {
			d.cancelSub = cancel
			d.wg.Add(1)
			go func() {
				defer d.wg.Done()
				for {
					select {
					case <-subCtx.Done():
						return
					case ev, ok := <-ch:
						if !ok {
							return
						}
						d.Enqueue(ev)
					}
				}
			}()
		} else {
			cancel()
		}
	}
	return d
}

// SetBaseURL sets the public Workbench origin used in chat notification links.
func (d *WebhookDispatcher) SetBaseURL(baseURL string) {
	if d == nil {
		return
	}
	d.hookMu.Lock()
	d.baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	d.hookMu.Unlock()
}

func (d *WebhookDispatcher) getBaseURL() string {
	d.hookMu.RLock()
	u := d.baseURL
	d.hookMu.RUnlock()
	return u
}

// DroppedEvents counts local queue overflows before per-hook delivery begins.
func (d *WebhookDispatcher) DroppedEvents() uint64 {
	if d == nil {
		return 0
	}
	return d.dropped.Load()
}

func (d *WebhookDispatcher) Enqueue(ev store.DomainEvent) {
	if d == nil || d.closed.Load() || ev.Type == "" {
		return
	}
	if d.store != nil {
		ev.EnsureID()
		if ev.EmittedAt.IsZero() {
			ev.EmittedAt = time.Now().UTC()
		}
		raw, err := json.Marshal(ev)
		if err != nil {
			d.recordDrop("Failed to marshal webhook event for outbox", err)
			return
		}
		now := time.Now().UTC()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err = d.store.EnqueueWebhookOutbox(ctx, store.WebhookOutboxRecord{
			ID:            ev.ID,
			EventType:     ev.Type,
			APIID:         ev.APIID,
			ResourceID:    ev.ConsumerID,
			PayloadJSON:   string(raw),
			Status:        store.OutboxPending,
			NextAttemptAt: now,
			CreatedAt:     now,
			UpdatedAt:     now,
		})
		cancel()
		if err != nil {
			d.recordDrop("Failed to persist webhook event in outbox", err)
			return
		}
		d.signalOutbox()
		return
	}
	select {
	case d.ch <- ev:
	default:
		d.recordDrop("Webhook queue full, event dropped", nil)
	}
}

func (d *WebhookDispatcher) signalOutbox() {
	if d.wakeupCh == nil {
		return
	}
	select {
	case d.wakeupCh <- struct{}{}:
	default:
	}
}

func (d *WebhookDispatcher) recordDrop(msg string, err error) {
	total := d.dropped.Add(1)
	now, last := time.Now().Unix(), d.lastDropWarning.Load()
	if now-last >= 60 && d.lastDropWarning.CompareAndSwap(last, now) {
		if err != nil {
			slog.Warn(msg, "dropped_total", total, "error", err)
		} else {
			slog.Warn(msg, "dropped_total", total, "capacity", cap(d.ch))
		}
	}
}

func (d *WebhookDispatcher) Close() error {
	if d == nil {
		return nil
	}
	d.stopOnce.Do(func() {
		d.closed.Store(true)
		if d.cancelSub != nil {
			d.cancelSub()
		}
		close(d.stopCh)
		d.wg.Wait()
	})
	return nil
}

func (d *WebhookDispatcher) worker() {
	defer d.wg.Done()
	if d.store != nil {
		d.outboxWorker()
		return
	}
	handle := func(ev store.DomainEvent) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		_ = d.dispatchEvent(ctx, ev, WebhookMaxAttempts)
		cancel()
	}
	for {
		select {
		case ev := <-d.ch:
			handle(ev)
		case <-d.stopCh:
			for {
				select {
				case ev := <-d.ch:
					handle(ev)
				default:
					return
				}
			}
		}
	}
}

func (d *WebhookDispatcher) outboxWorker() {
	interval := d.pollInterval
	if interval <= 0 {
		interval = webhookOutboxPollInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	d.drainOutbox()
	for {
		select {
		case <-d.wakeupCh:
			d.drainOutbox()
		case <-ticker.C:
			d.drainOutbox()
		case <-d.stopCh:
			return
		}
	}
}

func (d *WebhookDispatcher) drainOutbox() {
	for !d.closed.Load() {
		now := time.Now().UTC()
		claimCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		rows, err := d.store.ClaimWebhookOutbox(claimCtx, d.owner, now, now.Add(webhookLeaseTTL), 10)
		cancel()
		if err != nil {
			if !d.closed.Load() {
				slog.Warn("Claim webhook outbox failed", "error", err)
			}
			return
		}
		if len(rows) == 0 {
			return
		}
		for _, rec := range rows {
			d.processOutboxRecord(rec)
		}
	}
}

func (d *WebhookDispatcher) processOutboxRecord(rec store.WebhookOutboxRecord) {
	var ev store.DomainEvent
	if err := json.Unmarshal([]byte(rec.PayloadJSON), &ev); err != nil {
		slog.Warn("Invalid webhook outbox payload, marking failed", "outbox_id", rec.ID, "error", err)
		now := time.Now().UTC()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = d.store.RescheduleWebhookOutbox(ctx, rec.ID, d.owner, rec.Attempts, now, true, now)
		cancel()
		return
	}
	if ev.ID == "" {
		ev.ID = rec.ID
	}
	if ev.Type == "" {
		ev.Type = rec.EventType
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	dispatchErr := d.dispatchEvent(ctx, ev, 1)
	cancel()
	now := time.Now().UTC()
	doneCtx, doneCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer doneCancel()
	if dispatchErr == nil {
		_ = d.store.CompleteWebhookOutbox(doneCtx, rec.ID, d.owner, now)
		return
	}
	failed := rec.Attempts >= WebhookMaxAttempts
	nextAt := now
	if !failed {
		nextAt = now.Add(webhookOutboxBackoff(rec.Attempts))
	}
	_ = d.store.RescheduleWebhookOutbox(doneCtx, rec.ID, d.owner, rec.Attempts, nextAt, failed, now)
}

func webhookOutboxBackoff(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	return time.Duration(attempt*attempt) * time.Second
}

func (d *WebhookDispatcher) InvalidateCache() {
	d.hookMu.Lock()
	d.hooks = nil
	d.hooksLoaded = false
	d.hookMu.Unlock()
}

func (d *WebhookDispatcher) storeSeq() uint64 { return d.store.WebhookMutationSeq() }

func (d *WebhookDispatcher) loadEnabledHooks(ctx context.Context, forceRefresh bool) ([]store.WebhookRecord, error) {
	seq, now := d.storeSeq(), time.Now()
	if !forceRefresh {
		d.hookMu.RLock()
		if d.hooksLoaded && d.hooksSeq == seq && now.Sub(d.hooksAt) < 30*time.Second {
			hooks := d.hooks
			d.hookMu.RUnlock()
			return hooks, nil
		}
		d.hookMu.RUnlock()
	}

	resolved, err := d.store.ListEnabledWebhooksWithSecrets(ctx)
	if err != nil {
		return nil, err
	}
	d.hookMu.Lock()
	d.hooks = resolved
	d.hooksLoaded = true
	d.hooksSeq = d.storeSeq()
	d.hooksAt = now
	d.hookMu.Unlock()
	return resolved, nil
}

func (d *WebhookDispatcher) dispatchEvent(ctx context.Context, ev store.DomainEvent, maxAttempts int) error {
	if d.store == nil {
		return nil
	}
	ev.EnsureID()
	force := strings.HasPrefix(ev.Type, "webhook.")
	if force {
		d.InvalidateCache()
	}
	hooks, err := d.loadEnabledHooks(ctx, force)
	if err != nil {
		return err
	}
	if len(hooks) == 0 {
		return nil
	}
	var lastErr error
	for _, hk := range hooks {
		if !hk.Enabled || !webhookMatchesEvent(hk.Events, ev.Type) {
			continue
		}
		payload, err := webhookPayload(hk.URL, ev, d.getBaseURL())
		if err != nil {
			continue
		}
		if !d.claimDelivery(ctx, hk, ev) {
			continue
		}
		status, err := d.deliverWithRetry(ctx, hk, ev.Type, payload, maxAttempts)
		outcome := "failed"
		if status >= 200 && status < 300 {
			outcome = "delivered"
		} else if err != nil {
			lastErr = err
		} else {
			lastErr = fmt.Errorf("webhook returned HTTP %d", status)
		}
		d.completeDelivery(hk.ID, ev.ID, outcome)
	}
	return lastErr
}

// claimDelivery reserves the (webhook, event) pair for this replica. Another
// replica that already delivered or holds an unexpired lease returns false.
func (d *WebhookDispatcher) claimDelivery(ctx context.Context, hk store.WebhookRecord, ev store.DomainEvent) bool {
	now := time.Now().UTC()
	ok, err := d.store.ClaimWebhookDelivery(ctx, store.WebhookDeliveryRecord{
		DeliveryKey: hk.ID + ":" + ev.ID,
		WebhookID:   hk.ID,
		EventID:     ev.ID,
		EventType:   ev.Type,
		Owner:       d.owner,
	}, now, now.Add(webhookLeaseTTL))
	return err == nil && ok
}

func (d *WebhookDispatcher) completeDelivery(webhookID, eventID, status string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = d.store.CompleteWebhookDelivery(ctx, webhookID+":"+eventID, d.owner, status, time.Now().UTC())
}

func (d *WebhookDispatcher) SendTest(ctx context.Context, webhookID string) (int, error) {
	if d.store == nil {
		return 0, fmt.Errorf("store not initialized")
	}
	hk, err := d.store.GetWebhook(ctx, webhookID)
	if err != nil {
		return 0, err
	}
	if hk == nil {
		return 0, store.ErrNotFound
	}
	ev := store.DomainEvent{
		Type:      "webhook.test",
		EmittedAt: time.Now().UTC(),
		Payload:   map[string]any{"webhookId": hk.ID, "name": hk.Name},
	}
	payload, err := webhookPayload(hk.URL, ev, d.getBaseURL())
	if err != nil {
		return 0, err
	}
	// Test deliveries retry like event deliveries so a transient upstream
	// failure does not make the endpoint look permanently broken.
	return d.deliverWithRetry(ctx, *hk, ev.Type, payload, WebhookMaxAttempts)
}

func (d *WebhookDispatcher) deliverWithRetry(ctx context.Context, hk store.WebhookRecord, evType string, payload []byte, maxAttempts int) (int, error) {
	if d.validateURL != nil {
		if err := d.validateURL(hk.URL); err != nil {
			return 0, err
		}
	}
	deliveryID := ids.New("del_", 16)
	var lastStatus int
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return lastStatus, ctx.Err()
			case <-time.After(time.Duration(attempt) * 75 * time.Millisecond):
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, hk.URL, bytes.NewReader(payload))
		if err != nil {
			return 0, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Bastion-Event", evType)
		req.Header.Set("X-Bastion-Delivery", deliveryID)
		if hk.Secret != "" {
			mac := hmac.New(sha256.New, []byte(hk.Secret))
			_, _ = mac.Write(payload)
			req.Header.Set("X-Bastion-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
		}
		resp, err := d.client.Do(req)
		if err == nil {
			lastStatus = resp.StatusCode
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return resp.StatusCode, nil
			}
			lastErr = fmt.Errorf("webhook returned HTTP %d", resp.StatusCode)
		} else {
			// Unwrap *url.Error so the error text carries only the transport
			// failure, never the webhook URL (which may embed a secret in its
			// path or query).
			var urlErr *url.Error
			if errors.As(err, &urlErr) && urlErr.Err != nil {
				err = urlErr.Err
			}
			lastErr = err
		}
	}
	return lastStatus, lastErr
}

func webhookPayload(rawURL string, ev store.DomainEvent, baseURL string) ([]byte, error) {
	format := WebhookFormatForURL(rawURL)
	if format == "generic" {
		return json.Marshal(ev)
	}
	return RenderWebhookPayload(format, ev, BuildNotification(ev, baseURL))
}

func webhookMatchesEvent(patterns []string, evType string) bool {
	if len(patterns) == 0 {
		return true
	}
	for _, p := range patterns {
		p = strings.TrimSpace(p)
		if p == "*" || p == evType {
			return true
		}
		if strings.HasSuffix(p, ".*") && strings.HasPrefix(evType, strings.TrimSuffix(p, "*")) {
			return true
		}
	}
	return false
}
