package policy_test

import (
	"testing"
	"testing/fstest"

	configassets "github.com/andylaijianbo/bastionsql/v2/config"
	adrassets "github.com/andylaijianbo/bastionsql/v2/docs/adr"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
)

func TestEmbeddedPolicyLoadsWithADR0031(t *testing.T) {
	pol, err := policy.LoadFromFS(configassets.FS, "approval-policy.yaml", adrassets.FS, "embedded")
	if err != nil {
		t.Fatalf("expected embedded policy to load cleanly, got: %v", err)
	}
	if pol.ADR != "0031" {
		t.Fatalf("expected ADR 0031, got %q", pol.ADR)
	}
	if pol.ADRFile == "" {
		t.Fatalf("expected resolved ADRFile, got empty")
	}
	if pol.Version != "1" {
		t.Fatalf("expected version '1', got %q", pol.Version)
	}
	if len(pol.Rules) != 6 {
		t.Fatalf("expected 6 built-in rules, got %d", len(pol.Rules))
	}
	if pol.Hash == "" {
		t.Fatalf("expected non-empty canonical policy hash")
	}
}

func TestParseAndValidateRejectsMissingADR(t *testing.T) {
	yamlDoc := []byte("version: \"1\"\nadr: \"9999\"\nrules: []\n")
	_, err := policy.ParseAndValidate(yamlDoc, adrassets.FS, "test")
	if err == nil {
		t.Fatal("expected error for missing ADR 9999, got nil")
	}
}

func TestParseAndValidateRejectsUnknownTopLevelKey(t *testing.T) {
	yamlDoc := []byte("version: \"1\"\nallowWrite: true\nrules: []\n")
	_, err := policy.ParseAndValidate(yamlDoc, fstest.MapFS{}, "test")
	if err == nil {
		t.Fatal("expected error for unknown key allowWrite, got nil")
	}
}

func TestParseAndValidateRejectsYAMLAlias(t *testing.T) {
	yamlDoc := []byte("version: &v \"1\"\nadr: *v\nrules: []\n")
	_, err := policy.ParseAndValidate(yamlDoc, adrassets.FS, "test")
	if err == nil {
		t.Fatal("expected error for YAML anchor/alias, got nil")
	}
}
