package httpcontrol

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func TestDecodeBodyTreatsEmptyAsEmptyAndBadJSONAsClientError(t *testing.T) {
	var dst struct {
		N int `json:"n"`
	}
	if err := decodeBody(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/", strings.NewReader("")), 0, &dst); err != nil {
		t.Fatalf("empty body: %v", err)
	}
	err := decodeBody(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/", strings.NewReader("{")), 0, &dst)
	if be, ok := berr.AsBastionError(err); !ok || be.HTTPStatus != http.StatusBadRequest {
		t.Fatalf("malformed body = %v, want 400", err)
	}
	if err := decodeBody(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"n":2}`)), 0, &dst); err != nil || dst.N != 2 {
		t.Fatalf("valid body: %v %+v", err, dst)
	}
}
