package errors

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// TestErrorCodesAreDocumented keeps docs/errors.md, the target of every RFC
// 9457 problem "type" URI, in sync with the BASTION_* codes defined here.
func TestErrorCodesAreDocumented(t *testing.T) {
	src, err := os.ReadFile("errors.go")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := os.ReadFile(filepath.Join("..", "..", "..", "docs", "errors.md"))
	if err != nil {
		t.Fatal(err)
	}
	codes := regexp.MustCompile(`= "(BASTION_[A-Z_]+)"`).FindAllStringSubmatch(string(src), -1)
	if len(codes) == 0 {
		t.Fatal("no BASTION_* codes found in errors.go")
	}
	for _, m := range codes {
		anchor := `<a id="` + strings.ToLower(m[1]) + `"></a>`
		if !strings.Contains(string(doc), anchor) {
			t.Errorf("docs/errors.md is missing the %s anchor for %s", anchor, m[1])
		}
	}
}
