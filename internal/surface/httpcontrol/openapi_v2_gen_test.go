package httpcontrol

import (
	"bytes"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pb33f/libopenapi"
	"gopkg.in/yaml.v3"
)

var updateV2Spec = flag.Bool("update", false, "rewrite api/openapi/control-v2.yaml from control-v1.yaml")

const v2SpecHeader = "# Generated from control-v1.yaml. Do not edit by hand; regenerate with:\n" +
	"#   go test ./internal/surface/httpcontrol -run TestControlV2Spec -update\n"

// v2CreatePaths are the /api/v2 POST operations that answer 201 Created.
// Every other operation keeps the status documented for v1.
var v2CreatePaths = []string{
	"/api/v2/datasources", "/api/v2/apis", "/api/v2/candidates", "/api/v2/consumers",
	"/api/v2/bindings", "/api/v2/access-requests", "/api/v2/write-tickets", "/api/v2/accounts",
	"/api/v2/roles", "/api/v2/webhooks", "/api/v2/components", "/api/v2/release-batches",
	"/api/v2/accounts/{id}/tokens",
}

// v2Locations documents the Location header of creates that have a canonical GET URL.
var v2Locations = map[string]string{
	"/api/v2/apis":                 "URL of the created API, /api/v2/apis/{id}.",
	"/api/v2/accounts/{id}/tokens": "URL of the account's token collection, /api/v2/accounts/{id}/tokens.",
}

// v2Renames maps v1 paths that change in v2 (after the /api/v1 -> /api/v2 prefix swap).
var v2Renames = map[string]string{
	"/api/v2/iam/accounts/{id}/revoke-sessions": "/api/v2/accounts/{id}/revoke-sessions",
	"/api/v2/author-tokens/{id}":                "/api/v2/accounts/{id}/tokens/{tokenId}",
}

const v2InfoDescription = "Control Plane API v2. It serves the same operations as /api/v1 with consistent route names and 201 Created for resource creates (see docs/guides/control-api-v2.md). " +
	"This document lists only the /api/v2 paths. The unversioned endpoints (/auth, /oauth, /scim, /.well-known) are shared by both versions and stay documented in control-v1.yaml. /api/v1 remains fully supported.\n"

func yamlMapGet(n *yaml.Node, key string) *yaml.Node {
	for i := 0; i+1 < len(n.Content); i += 2 {
		if n.Content[i].Value == key {
			return n.Content[i+1]
		}
	}
	return nil
}

func yamlMapDelete(n *yaml.Node, key string) {
	for i := 0; i+1 < len(n.Content); i += 2 {
		if n.Content[i].Value == key {
			n.Content = append(n.Content[:i], n.Content[i+2:]...)
			return
		}
	}
}

func mustYAML(t *testing.T, src string) *yaml.Node {
	t.Helper()
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(src), &doc); err != nil {
		t.Fatalf("parse snippet: %v", err)
	}
	return doc.Content[0]
}

// buildV2Spec derives the /api/v2 document from the v1 one, keeping key order
// and flow/block styling so the output stays reviewable next to control-v1.yaml.
func buildV2Spec(t *testing.T, v1 []byte) []byte {
	t.Helper()
	var doc yaml.Node
	if err := yaml.Unmarshal(v1, &doc); err != nil {
		t.Fatalf("parse control-v1.yaml: %v", err)
	}
	root := doc.Content[0]

	info := yamlMapGet(root, "info")
	yamlMapGet(info, "title").Value = "BastionSQL Control Plane API v2"
	yamlMapGet(info, "version").Value = "2.0.0"
	desc := yamlMapGet(info, "description")
	desc.Value, desc.Style = v2InfoDescription, yaml.FoldedStyle

	paths := yamlMapGet(root, "paths")
	kept := paths.Content[:0:0]
	for i := 0; i+1 < len(paths.Content); i += 2 {
		key, val := paths.Content[i], paths.Content[i+1]
		if !strings.HasPrefix(key.Value, "/api/v1/") {
			continue
		}
		key.Value = "/api/v2/" + strings.TrimPrefix(key.Value, "/api/v1/")
		if to, ok := v2Renames[key.Value]; ok {
			key.Value = to
			renameV2Operation(t, key.Value, val)
		}
		kept = append(kept, key, val)
	}
	paths.Content = kept

	for _, p := range v2CreatePaths {
		post := yamlMapGet(yamlMapGet(paths, p), "post")
		if post == nil {
			t.Fatalf("control-v1.yaml has no POST for %s", strings.Replace(p, "/api/v2", "/api/v1", 1))
		}
		markCreated(t, p, post)
	}

	// Drop tags that no /api/v2 operation uses (Auth, OAuth, SCIM, ...).
	used := map[string]bool{}
	for i := 1; i < len(paths.Content); i += 2 {
		for j := 1; j < len(paths.Content[i].Content); j += 2 {
			if tags := yamlMapGet(paths.Content[i].Content[j], "tags"); tags != nil {
				for _, tag := range tags.Content {
					used[tag.Value] = true
				}
			}
		}
	}
	if tags := yamlMapGet(root, "tags"); tags != nil {
		keep := tags.Content[:0:0]
		for _, tag := range tags.Content {
			if used[yamlMapGet(tag, "name").Value] {
				keep = append(keep, tag)
			}
		}
		tags.Content = keep
	}

	var buf bytes.Buffer
	buf.WriteString(v2SpecHeader)
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(&doc); err != nil {
		t.Fatalf("encode control-v2.yaml: %v", err)
	}
	if err := enc.Close(); err != nil {
		t.Fatalf("encode control-v2.yaml: %v", err)
	}
	return buf.Bytes()
}

// renameV2Operation adjusts the operations of a renamed path: the token
// revocation gains the {tokenId} path parameter and is scoped to the account.
func renameV2Operation(t *testing.T, path string, item *yaml.Node) {
	t.Helper()
	if path != "/api/v2/accounts/{id}/tokens/{tokenId}" {
		return
	}
	del := yamlMapGet(item, "delete")
	yamlMapGet(del, "summary").Value = "Revoke a personal author token of the account (the token must belong to the account)"
	yamlMapGet(del, "parameters").Content = mustYAML(t, `
- in: path
  name: id
  required: true
  schema:
    type: string
- in: path
  name: tokenId
  required: true
  schema:
    type: string
`).Content
}

// markCreated turns the 200 response of a create into 201 Created.
func markCreated(t *testing.T, path string, post *yaml.Node) {
	t.Helper()
	responses := yamlMapGet(post, "responses")
	for i := 0; i+1 < len(responses.Content); i += 2 {
		if responses.Content[i].Value != "200" {
			continue
		}
		responses.Content[i].Value = "201"
		resp := responses.Content[i+1]
		d := yamlMapGet(resp, "description")
		d.Value = "Created. " + d.Value
		if loc, ok := v2Locations[path]; ok {
			header := mustYAML(t, "Location:\n  description: "+loc+"\n  schema:\n    type: string\n")
			// Insert after description, before content.
			resp.Content = append(resp.Content[:2:2], append([]*yaml.Node{{Kind: yaml.ScalarNode, Tag: "!!str", Value: "headers"}, header}, resp.Content[2:]...)...)
		}
		return
	}
	t.Fatalf("POST %s has no 200 response in control-v1.yaml", path)
}

// TestControlV2Spec keeps api/openapi/control-v2.yaml equal to the transform
// of control-v1.yaml. Run with -update after editing control-v1.yaml.
func TestControlV2Spec(t *testing.T) {
	dir := filepath.Join("..", "..", "..", "api", "openapi")
	v1, err := os.ReadFile(filepath.Join(dir, "control-v1.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	want := buildV2Spec(t, v1)
	v2Path := filepath.Join(dir, "control-v2.yaml")
	if *updateV2Spec {
		if err := os.WriteFile(v2Path, want, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	got, err := os.ReadFile(v2Path)
	if err != nil {
		t.Fatalf("read control-v2.yaml: %v (generate it with -update)", err)
	}
	if !bytes.Equal(bytes.ReplaceAll(got, []byte("\r\n"), []byte("\n")), want) {
		t.Fatal("api/openapi/control-v2.yaml is out of date with control-v1.yaml; run: go test ./internal/surface/httpcontrol -run TestControlV2Spec -update")
	}
	doc, err := libopenapi.NewDocument(got)
	if err != nil {
		t.Fatalf("control-v2.yaml is not an OpenAPI document: %v", err)
	}
	if _, err := doc.BuildV3Model(); err != nil {
		t.Fatalf("control-v2.yaml failed OpenAPI 3.1 validation: %v", err)
	}
}
