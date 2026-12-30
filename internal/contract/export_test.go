package contract_test

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
)

func exportContracts(t *testing.T) []contract.EffectiveContract {
	t.Helper()
	def := contract.APIDefinition{
		API: contract.APIMeta{
			ID: "orders-export", Name: "Orders export", Kind: contract.KindSQLRead,
			Method: "GET", Path: "/v1/orders/:id",
		},
		SQL: "SELECT id, status FROM orders WHERE id = :id AND status = :status",
		Params: []params.ParamDef{
			{Name: "id", Type: "INTEGER", Source: "PATH", Required: true, Example: "42"},
			{Name: "status", Type: "STRING", Source: "QUERY", Enum: []string{"paid", "pending"}},
		},
		Fields: []contract.FieldDef{{Name: "id", Type: "INTEGER"}, {Name: "status", Type: "STRING"}},
	}
	ir, err := contract.CompileCapabilityIR("orders-export", def)
	if err != nil {
		t.Fatalf("CompileCapabilityIR: %v", err)
	}
	return []contract.EffectiveContract{contract.ProjectEffectiveFields(ir, "dev", nil, 60)}
}

func TestBuildPostmanCollection(t *testing.T) {
	raw, err := contract.BuildPostmanCollection("https://bastion.example.com/", exportContracts(t))
	if err != nil {
		t.Fatalf("BuildPostmanCollection: %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("invalid Postman JSON: %v", err)
	}
	s := string(raw)
	for _, want := range []string{`"schema"`, `"bearer"`, `"{{token}}"`, `"{{baseUrl}}"`, `https://bastion.example.com`, `"dev"`, `"42"`, `"paid"`} {
		if !strings.Contains(s, want) {
			t.Fatalf("Postman collection missing %q: %s", want, s)
		}
	}
}

func TestBuildBrunoCollection(t *testing.T) {
	raw, err := contract.BuildBrunoCollection("https://bastion.example.com", exportContracts(t))
	if err != nil {
		t.Fatalf("BuildBrunoCollection: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatalf("invalid zip: %v", err)
	}
	files := map[string]string{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		_ = rc.Close()
		files[f.Name] = string(b)
	}
	if _, ok := files["bruno.json"]; !ok {
		t.Fatalf("missing bruno.json: %v", files)
	}
	env := files["environments/Prod.bru"]
	if !strings.Contains(env, "baseUrl: https://bastion.example.com") || !strings.Contains(env, "token:") {
		t.Fatalf("unexpected environment file: %q", env)
	}
	found := false
	for name, content := range files {
		if strings.HasSuffix(name, ".bru") && strings.Contains(content, "auth: bearer") && strings.Contains(content, "{{token}}") {
			found = true
			if !strings.Contains(content, "{{baseUrl}}/svc/dev/v1/orders/{{id}}") {
				t.Fatalf("unexpected request URL in %s: %s", name, content)
			}
		}
	}
	if !found {
		t.Fatalf("no authenticated Bruno request file found: %v", files)
	}
}

func TestValidateExportFormat(t *testing.T) {
	if err := contract.ValidateExportFormat("postman"); err != nil {
		t.Fatalf("postman rejected: %v", err)
	}
	if err := contract.ValidateExportFormat("bruno"); err != nil {
		t.Fatalf("bruno rejected: %v", err)
	}
	if err := contract.ValidateExportFormat("insomnia"); err == nil {
		t.Fatal("expected unsupported format to fail")
	}
}
