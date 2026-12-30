package httpconsumer

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
)

func TestExtractRequestParamsKeepsExactJSONIntegers(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/svc/orders/get?env=prod", strings.NewReader(`{"orderId":9007199254740993}`))
	rec := httptest.NewRecorder()
	out, err := extractRequestParams(rec, req, req.URL.Query(), map[string]string{"id": "p1"})
	if err != nil {
		t.Fatalf("extractRequestParams: %v", err)
	}
	n, ok := out["orderId"].(json.Number)
	if !ok || n.String() != "9007199254740993" {
		t.Fatalf("orderId = %#v, want exact json.Number 9007199254740993", out["orderId"])
	}
	coerced, err := params.CoerceAndValidate([]params.ParamDef{{Name: "orderId", Type: "INTEGER", Required: true}}, out)
	if err != nil {
		t.Fatalf("CoerceAndValidate: %v", err)
	}
	if got := coerced["orderId"]; got != int64(9007199254740993) {
		t.Fatalf("coerced orderId = %#v, want int64(9007199254740993)", got)
	}
}
