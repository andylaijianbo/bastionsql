package pythonsandbox

import (
	"context"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func testRunner(t *testing.T) *Runner {
	t.Helper()
	for _, bin := range []string{"python3", "python"} {
		if _, err := exec.LookPath(bin); err == nil {
			r, err := NewRunner(bin)
			if err != nil {
				t.Fatalf("NewRunner(%s): %v", bin, err)
			}
			return r
		}
	}
	t.Skip("python interpreter not available; skipping sandbox integration test")
	return nil
}

func TestTransformRunsUserScript(t *testing.T) {
	r := testRunner(t)
	script := `
def transform(payload):
    return [{"id": row["id"], "double": row["n"] * 2} for row in payload["rows"]]
`
	got, err := r.Transform(context.Background(), script, map[string]any{
		"rows": []map[string]any{{"id": "a", "n": 2}, {"id": "b", "n": 3}},
	}, 5*time.Second, 128)
	if err != nil {
		t.Fatalf("Transform: %v", err)
	}
	if len(got.Rows) != 2 || got.Rows[0]["double"] != float64(4) || got.Rows[1]["id"] != "b" {
		t.Fatalf("unexpected rows: %+v", got.Rows)
	}
}

func TestTransformAcceptsEnvelope(t *testing.T) {
	r := testRunner(t)
	script := `def transform(payload):
    return {"rows": [{"ok": True}], "truncated": True}
`
	got, err := r.Transform(context.Background(), script, map[string]any{"rows": []any{}}, 5*time.Second, 128)
	if err != nil {
		t.Fatalf("Transform: %v", err)
	}
	if len(got.Rows) != 1 || !got.Truncated {
		t.Fatalf("unexpected envelope result: %+v", got)
	}
}

func TestTransformTimesOut(t *testing.T) {
	r := testRunner(t)
	script := "import time\ndef transform(payload):\n    time.sleep(10)\n    return []\n"
	start := time.Now()
	_, err := r.Transform(context.Background(), script, map[string]any{"rows": []any{}}, 300*time.Millisecond, 128)
	if err == nil {
		t.Fatalf("expected a timeout error")
	}
	if !strings.Contains(err.Error(), "exceeded") {
		t.Fatalf("expected timeout error, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("timeout took too long: %s", elapsed)
	}
}

func TestTransformRejectsBadOutput(t *testing.T) {
	r := testRunner(t)
	script := "def transform(payload):\n    return 'not rows'\n"
	if _, err := r.Transform(context.Background(), script, map[string]any{}, 5*time.Second, 128); err == nil {
		t.Fatalf("expected invalid output to be rejected")
	}
}

func TestTransformRequiresFunction(t *testing.T) {
	r := testRunner(t)
	if _, err := r.Transform(context.Background(), "x = 1\n", map[string]any{}, 5*time.Second, 128); err == nil {
		t.Fatalf("expected missing transform() to be rejected")
	}
}
