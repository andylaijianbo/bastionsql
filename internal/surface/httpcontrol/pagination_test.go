package httpcontrol

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
)

func TestPageItemsWalksEveryItemOnce(t *testing.T) {
	items := []int{1, 2, 3, 4, 5}
	var got []int
	p := pageRequest{limit: 2}
	for pages := 0; ; pages++ {
		if pages > 5 {
			t.Fatal("pagination did not terminate")
		}
		page, next := pageItems(items, p)
		got = append(got, page...)
		if next == "" {
			break
		}
		off, ok := decodeCursor(next)
		if !ok {
			t.Fatalf("nextCursor %q does not decode", next)
		}
		p.offset = off
	}
	if fmt.Sprint(got) != fmt.Sprint(items) {
		t.Fatalf("walked %v, want %v", got, items)
	}
	if page, next := pageItems(items, pageRequest{}); len(page) != 5 || next != "" {
		t.Fatalf("no limit must return every item without a cursor, got %v %q", page, next)
	}
	if page, next := pageItems(items, pageRequest{limit: 2, offset: 9}); len(page) != 0 || next != "" {
		t.Fatalf("offset past the end must return an empty last page, got %v %q", page, next)
	}
}

func TestControlListsPaginateAndRejectBadParams(t *testing.T) {
	ctx := context.Background()
	st := newControlFixStore(t, "file:ctrl_pagination?mode=memory&cache=shared", "ctrl-hmac-test-secret-0123456789")
	tokens := createControlTokens(t, st, "admin")
	for i := 0; i < 5; i++ {
		if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: fmt.Sprintf("page-consumer-%d", i), Name: "C", Kind: "agent", Status: store.StatusActive}); err != nil {
			t.Fatal(err)
		}
	}
	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	r := chi.NewRouter()
	NewHandler(st, gov, nil, nil, nil).Mount(r)

	type page struct {
		Items      []map[string]any `json:"items"`
		NextCursor string           `json:"nextCursor"`
	}
	get := func(path string) (int, page) {
		rec, raw := doControlReq(r, http.MethodGet, path, tokens["admin"], nil)
		var p page
		_ = json.Unmarshal(raw, &p)
		return rec.Code, p
	}

	_, all := get("/api/v1/consumers")
	if len(all.Items) < 5 || all.NextCursor != "" {
		t.Fatalf("without limit the full list must be returned, got %d items cursor=%q", len(all.Items), all.NextCursor)
	}
	seen := map[string]bool{}
	path := "/api/v1/consumers?limit=2"
	for pages := 0; ; pages++ {
		if pages > len(all.Items) {
			t.Fatal("pagination did not terminate")
		}
		code, p := get(path)
		if code != http.StatusOK || len(p.Items) > 2 {
			t.Fatalf("page %d: status=%d items=%d", pages, code, len(p.Items))
		}
		for _, it := range p.Items {
			id, _ := it["id"].(string)
			if seen[id] {
				t.Fatalf("consumer %s returned twice", id)
			}
			seen[id] = true
		}
		if p.NextCursor == "" {
			break
		}
		path = "/api/v1/consumers?limit=2&cursor=" + url.QueryEscape(p.NextCursor)
	}
	if len(seen) != len(all.Items) {
		t.Fatalf("paging returned %d consumers, the full list has %d", len(seen), len(all.Items))
	}

	for _, bad := range []string{"limit=0", "limit=501", "limit=abc", "limit=2&cursor=not-a-cursor"} {
		rec, raw := doControlReq(r, http.MethodGet, "/api/v1/consumers?"+bad, tokens["admin"], nil)
		if rec.Code != http.StatusBadRequest || rec.Header().Get("Content-Type") != "application/problem+json" {
			t.Fatalf("%s: status=%d content-type=%q body=%s", bad, rec.Code, rec.Header().Get("Content-Type"), raw)
		}
		var prob struct {
			Type, Title, Code, Instance string
			Status                      int
			Error                       struct{ Code string }
		}
		if err := json.Unmarshal(raw, &prob); err != nil {
			t.Fatal(err)
		}
		if prob.Status != 400 || prob.Title != "Bad Request" || prob.Code != "BASTION_VALIDATION_FAILED" || prob.Error.Code != prob.Code ||
			prob.Type != "https://github.com/andylaijianbo/bastionsql/blob/main/docs/errors.md#bastion_validation_failed" || prob.Instance != "/api/v1/consumers" {
			t.Fatalf("%s: unexpected problem body %s", bad, raw)
		}
	}
}

func TestAuditListUsesStableSequenceCursor(t *testing.T) {
	ctx := context.Background()
	st := newControlFixStore(t, "file:ctrl_audit_pages?mode=memory&cache=shared", "ctrl-hmac-test-secret-0123456789")
	tokens := createControlTokens(t, st, "admin")
	for i := 0; i < 7; i++ {
		audit.Record(ctx, st, audit.Event{EventID: fmt.Sprintf("evt_page_%d", i), ActorID: "admin", Action: "test.page", ResourceType: "api", ResourceID: "x"})
	}
	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	r := chi.NewRouter()
	NewHandler(st, gov, nil, nil, nil).Mount(r)

	var seqs []int64
	path := "/api/v1/audit?limit=3"
	for pages := 0; ; pages++ {
		if pages > 10 {
			t.Fatal("audit pagination did not terminate")
		}
		rec, raw := doControlReq(r, http.MethodGet, path, tokens["admin"], nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, raw)
		}
		var p struct {
			Items      []audit.Event `json:"items"`
			NextCursor string        `json:"nextCursor"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			t.Fatal(err)
		}
		for _, ev := range p.Items {
			seqs = append(seqs, ev.Seq)
		}
		if p.NextCursor == "" {
			break
		}
		path = "/api/v1/audit?limit=3&cursor=" + url.QueryEscape(p.NextCursor)
	}
	if len(seqs) < 7 {
		t.Fatalf("expected at least the 7 recorded events, got %v", seqs)
	}
	for i := 1; i < len(seqs); i++ {
		if seqs[i] >= seqs[i-1] {
			t.Fatalf("audit pages must be strictly newest-first without overlap: %v", seqs)
		}
	}
	if seqs[len(seqs)-1] != 1 {
		t.Fatalf("paging must reach the first event, got %v", seqs)
	}
}
