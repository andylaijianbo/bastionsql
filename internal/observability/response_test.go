package observability

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSharedResponseRecorder(t *testing.T) {
	w := httptest.NewRecorder()
	trace := RecordResponse(w)
	log := RecordResponse(trace)
	metrics := RecordResponse(log)
	metrics.WriteHeader(http.StatusForbidden)
	_, _ = metrics.Write([]byte("denied"))
	metrics.Flush()
	if !w.Flushed || trace.Status() != w.Code || log.Bytes() != w.Body.Len() || trace != metrics || metrics.Unwrap() != w {
		t.Fatalf("flushed=%v status=%d bytes=%d", w.Flushed, trace.Status(), log.Bytes())
	}
}

func TestImplicitResponseStatus(t *testing.T) {
	w := httptest.NewRecorder()
	r := RecordResponse(w)
	_, _ = r.Write([]byte("ok"))
	r.WriteHeader(http.StatusInternalServerError)
	if r.Status() != http.StatusOK || r.Status() != w.Code {
		t.Fatalf("status=%d wire=%d", r.Status(), w.Code)
	}
}
