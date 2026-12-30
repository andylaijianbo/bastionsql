package httpcontrol

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/go-chi/chi/v5"
)

func newControlFixStore(t *testing.T, dsn, hmacSecret string) *sqlite.Store {
	t.Helper()
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, dsn, migrations.FS, kr, []byte(hmacSecret))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	for _, acc := range []store.AccountRecord{
		{ID: "admin", Name: "Admin", Kind: "human", Roles: []string{rbac.RolePlatformAdmin}, Status: "active"},
		{ID: "reviewer", Name: "Reviewer", Kind: "human", Roles: []string{rbac.RoleReviewer}, Status: "active"},
	} {
		if err := st.UpsertAccount(ctx, acc); err != nil {
			t.Fatalf("UpsertAccount(%s): %v", acc.ID, err)
		}
	}
	return st
}

func createControlTokens(t *testing.T, st *sqlite.Store, ids ...string) map[string]string {
	t.Helper()
	ctx := context.Background()
	tokens := map[string]string{}
	for _, id := range ids {
		raw := "bsql_a_" + id + "_fix_token"
		tokens[id] = raw
		if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_" + id, AccountID: id, Name: "test", Prefix: raw[:12], TokenHash: hash.SHA256Hex([]byte(raw))}); err != nil {
			t.Fatalf("CreateAuthorToken(%s): %v", id, err)
		}
	}
	return tokens
}

func doControlReq(router chi.Router, method, path, token string, body any) (*httptest.ResponseRecorder, []byte) {
	var reader *bytes.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec, rec.Body.Bytes()
}

func TestListInvocationsUnknownTraceReturnsEmptyArray(t *testing.T) {
	ctx := context.Background()
	st := newControlFixStore(t, "file:ctrl_inv_empty_items?mode=memory&cache=shared", "ctrl-hmac-test-secret-0123456789")
	tokens := createControlTokens(t, st, "admin")
	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)

	rec, raw := doControlReq(r, http.MethodGet, "/api/v1/invocations?traceId=does-not-exist", tokens["admin"], nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", rec.Code, raw)
	}
	if !strings.Contains(string(raw), `"items":[]`) {
		t.Fatalf("expected items to be an empty array, got %s", raw)
	}
	// Sanity check the store really returns a nil slice for an unknown trace.
	items, err := st.ListInvocationsByTrace(ctx, "does-not-exist", "", 100)
	if err != nil || items != nil {
		t.Fatalf("expected nil slice from store, got %v err=%v", items, err)
	}
}

func TestWebhookTestEndpointReportsUpstreamStatusWithRetries(t *testing.T) {
	ctx := context.Background()
	st := newControlFixStore(t, "file:ctrl_webhook_test_fix?mode=memory&cache=shared", "ctrl-hmac-test-secret-0123456789")
	tokens := createControlTokens(t, st, "admin")

	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer upstream.Close()
	if err := st.UpsertWebhook(ctx, store.WebhookRecord{
		ID: "wh_fail", Name: "Failing Hook", URL: upstream.URL, Events: []string{"*"}, Enabled: true, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertWebhook: %v", err)
	}

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil, nil)
	disp := governance.NewWebhookDispatcher(st, upstream.Client(), nil)
	defer func() { _ = disp.Close() }()
	h.SetWebhookDispatcher(disp)
	r := chi.NewRouter()
	h.Mount(r)

	rec, raw := doControlReq(r, http.MethodPost, "/api/v1/webhooks/wh_fail/test", tokens["admin"], map[string]any{})
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for upstream failure, got %d body=%s", rec.Code, raw)
	}
	var resp struct {
		Error struct {
			Code    string         `json:"code"`
			Message string         `json:"message"`
			Details map[string]any `json:"details"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatalf("decode response: %v (%s)", err, raw)
	}
	if resp.Error.Code != "BASTION_EXECUTION_FAILED" {
		t.Fatalf("expected BASTION_EXECUTION_FAILED, got %q", resp.Error.Code)
	}
	if resp.Error.Message == "Internal server error" || !strings.Contains(resp.Error.Message, "HTTP 500") {
		t.Fatalf("expected message to name the upstream status, got %q", resp.Error.Message)
	}
	if got := resp.Error.Details["upstreamStatus"]; got != float64(http.StatusInternalServerError) {
		t.Fatalf("expected details.upstreamStatus=500, got %v", got)
	}
	if got := resp.Error.Details["attempts"]; got != float64(governance.WebhookMaxAttempts) {
		t.Fatalf("expected details.attempts=%d, got %v", governance.WebhookMaxAttempts, got)
	}
	if n := hits.Load(); n != governance.WebhookMaxAttempts {
		t.Fatalf("expected %d upstream attempts, got %d", governance.WebhookMaxAttempts, n)
	}

	// A missing webhook id is still a 404.
	rec, raw = doControlReq(r, http.MethodPost, "/api/v1/webhooks/wh_missing/test", tokens["admin"], map[string]any{})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for missing webhook, got %d body=%s", rec.Code, raw)
	}
}

func TestWriteTicketApprovalPublishesDomainEvent(t *testing.T) {
	ctx := context.Background()
	st := newControlFixStore(t, "file:ctrl_ticket_event_fix?mode=memory&cache=shared", "ctrl-hmac-test-secret-0123456789")
	tokens := createControlTokens(t, st, "admin", "reviewer")
	if err := st.UpsertAPI(ctx, store.APIRecord{ID: "inventory-restock", Name: "Inventory Restock"}); err != nil {
		t.Fatalf("UpsertAPI: %v", err)
	}
	subCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	events, err := st.EventBus().Subscribe(subCtx)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)

	rec, created := doControlReq(r, http.MethodPost, "/api/v1/write-tickets", tokens["admin"], map[string]any{
		"apiId": "inventory-restock", "environment": "prod", "maxEstimatedRows": 25, "reason": "restock batch",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("request ticket status = %d body=%s", rec.Code, created)
	}
	var ticket struct{ ID string }
	_ = json.Unmarshal(created, &ticket)

	// No approved event may be emitted before the approval happens.
	select {
	case ev := <-events:
		if ev.Type == "write_ticket.approved" {
			t.Fatalf("write_ticket.approved emitted before approval: %+v", ev)
		}
	default:
	}

	rec, raw := doControlReq(r, http.MethodPost, "/api/v1/write-tickets/"+ticket.ID+"/approve", tokens["reviewer"], map[string]any{})
	if rec.Code != http.StatusOK {
		t.Fatalf("approve status = %d body=%s", rec.Code, raw)
	}

	var approved *store.DomainEvent
	for deadline := time.Now().Add(2 * time.Second); approved == nil && time.Now().Before(deadline); {
		select {
		case ev, ok := <-events:
			if !ok {
				t.Fatalf("event channel closed before write_ticket.approved arrived")
			}
			if ev.Type == "write_ticket.approved" {
				ev := ev
				approved = &ev
			}
		case <-time.After(50 * time.Millisecond):
		}
	}
	if approved == nil {
		t.Fatalf("expected a write_ticket.approved domain event after approval")
	}
	if approved.APIID != "inventory-restock" || approved.Environment != "prod" {
		t.Fatalf("unexpected event routing: apiID=%q env=%q", approved.APIID, approved.Environment)
	}
	if approved.Payload["ticketId"] != ticket.ID || approved.Payload["approvedBy"] != "reviewer" || approved.Payload["requestedBy"] != "admin" {
		t.Fatalf("unexpected event payload: %+v", approved.Payload)
	}
	if approved.Payload["maxEstimatedRows"] != 25 {
		t.Fatalf("expected maxEstimatedRows=25 in payload, got %v", approved.Payload["maxEstimatedRows"])
	}

	// A rejected approval (self-approval) must not emit another approved event.
	rec, _ = doControlReq(r, http.MethodPost, "/api/v1/write-tickets/"+ticket.ID+"/approve", tokens["reviewer"], map[string]any{})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected second approval to be 403, got %d", rec.Code)
	}
	select {
	case ev := <-events:
		if ev.Type == "write_ticket.approved" {
			t.Fatalf("rejected approval must not emit write_ticket.approved: %+v", ev)
		}
	default:
	}
}
