package starlarktransform

import (
	"context"
	"strings"
	"testing"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func TestBasicTransform(t *testing.T) {
	r := NewRunner()
	script := `
def transform(payload):
    out = []
    for row in payload["rows"]:
        out.append({"id": row["id"], "double": row["n"] * 2})
    return out
`
	got, err := r.Transform(context.Background(), script, map[string]any{
		"rows": []map[string]any{{"id": "a", "n": 2}, {"id": "b", "n": 3}},
	}, 2*time.Second, 0)
	if err != nil {
		t.Fatalf("Transform: %v", err)
	}
	if len(got.Rows) != 2 || got.Truncated {
		t.Fatalf("unexpected result: %+v", got)
	}
	if got.Rows[0]["double"] != float64(4) || got.Rows[1]["id"] != "b" {
		t.Fatalf("unexpected rows: %+v", got.Rows)
	}
}

func TestJSONEncodeDecode(t *testing.T) {
	r := NewRunner()
	script := `
def transform(payload):
    raw = json.encode({"seen": len(payload["rows"])})
    parsed = json.decode(raw)
    return [{"seen": parsed["seen"], "encoded": raw}]
`
	got, err := r.Transform(context.Background(), script, map[string]any{
		"rows": []map[string]any{{"id": 1}, {"id": 2}},
	}, 2*time.Second, 0)
	if err != nil {
		t.Fatalf("Transform: %v", err)
	}
	if len(got.Rows) != 1 || got.Rows[0]["seen"] != float64(2) || got.Rows[0]["encoded"] != `{"seen":2}` {
		t.Fatalf("unexpected json roundtrip result: %+v", got.Rows)
	}
}

func TestDictEnvelopeWithTruncated(t *testing.T) {
	r := NewRunner()
	script := `
def transform(payload):
    return {"rows": [{"ok": True}], "truncated": True}
`
	got, err := r.Transform(context.Background(), script, map[string]any{"rows": []any{}}, 2*time.Second, 0)
	if err != nil {
		t.Fatalf("Transform: %v", err)
	}
	if len(got.Rows) != 1 || !got.Truncated || got.Rows[0]["ok"] != true {
		t.Fatalf("unexpected envelope: %+v", got)
	}
}

func TestStepLimitExceeded(t *testing.T) {
	r := NewRunner()
	script := `
def transform(payload):
    total = 0
    for i in range(100000):
        total += i
    return [{"total": total}]
`
	_, err := r.Transform(context.Background(), script, map[string]any{"rows": []any{}}, 5*time.Second, 500)
	if err == nil {
		t.Fatal("expected step limit error")
	}
	if !strings.Contains(err.Error(), "steps") {
		t.Fatalf("expected step-limit message, got: %v", err)
	}
}

func TestTimeoutAndCancel(t *testing.T) {
	r := NewRunner()
	script := `
def transform(payload):
    items = list(range(500))
    for i in range(100000):
        json.encode(items)
    return []
`
	start := time.Now()
	_, err := r.Transform(context.Background(), script, map[string]any{"rows": []any{}}, 30*time.Millisecond, CapMaxSteps)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeTimeout {
		t.Fatalf("expected CodeTimeout, got: %v", err)
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("timeout took too long: %s", time.Since(start))
	}

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(25 * time.Millisecond)
		cancel()
	}()
	_, err = r.Transform(ctx, script, map[string]any{"rows": []any{}}, 5*time.Second, CapMaxSteps)
	if err == nil {
		t.Fatal("expected cancel error")
	}
}

func TestMissingOrNonCallableTransform(t *testing.T) {
	r := NewRunner()
	if _, err := r.Transform(context.Background(), "x = 1\n", map[string]any{}, 2*time.Second, 0); err == nil {
		t.Fatal("expected missing transform error")
	}
	if _, err := r.Transform(context.Background(), "transform = 42\n", map[string]any{}, 2*time.Second, 0); err == nil {
		t.Fatal("expected non-callable transform error")
	}
}

func TestInvalidReturnTypes(t *testing.T) {
	r := NewRunner()
	cases := []struct {
		name   string
		script string
	}{
		{"string", `def transform(p): return "bad"`},
		{"int", `def transform(p): return 123`},
		{"none", `def transform(p): return None`},
		{"dict_missing_rows", `def transform(p): return {"other": []}`},
		{"dict_rows_not_list", `def transform(p): return {"rows": "nope"}`},
		{"list_with_scalar", `def transform(p): return [1, 2]`},
		{"list_with_none", `def transform(p): return [None]`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := r.Transform(context.Background(), tc.script, map[string]any{}, 2*time.Second, 0); err == nil {
				t.Fatalf("expected invalid return error for %s", tc.name)
			}
		})
	}
}

func TestNoIOAccess(t *testing.T) {
	r := NewRunner()
	scripts := []struct {
		name   string
		script string
	}{
		{"open", `def transform(p): return [{"x": open("/etc/passwd").read()}]`},
		{"os", `def transform(p): return [{"x": os.environ}]`},
		{"http", `def transform(p): return [{"x": http.get("http://example.com")}]`},
		{"load", "load(\"os\", \"environ\")\ndef transform(p): return []\n"},
	}
	for _, tc := range scripts {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := r.Transform(context.Background(), tc.script, map[string]any{}, 2*time.Second, 0); err == nil {
				t.Fatalf("expected %s to be unavailable in zero-IO Starlark sandbox", tc.name)
			}
		})
	}
}
