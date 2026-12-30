package mcpconsumer

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/gob"
	"errors"
	"fmt"
	"math/rand/v2"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// TestPaginateMatchesSDK checks that the shared server's caller-specific
// resources/list pages and order are the ones the SDK produces when the same
// resources are registered on a server, and that each side accepts the
// other's cursors (gob type IDs make the bytes differ; the decoded position
// is the same).
func TestPaginateMatchesSDK(t *testing.T) {
	ctx := context.Background()
	var resources []*mcp.Resource
	for _, i := range rand.Perm(250) {
		resources = append(resources, &mcp.Resource{URI: fmt.Sprintf("bastion://contracts/prod/api-%03d", i), Name: fmt.Sprint(i), MIMEType: "application/json"})
	}
	srv := mcp.NewServer(&mcp.Implementation{Name: "ref", Version: "v"}, &mcp.ServerOptions{PageSize: listPageSize})
	read := func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) { return nil, nil }
	for _, r := range resources {
		srv.AddResource(r, read)
	}
	st, ct := mcp.NewInMemoryTransports()
	if _, err := srv.Connect(ctx, st, nil); err != nil {
		t.Fatal(err)
	}
	cs, err := mcp.NewClient(&mcp.Implementation{Name: "c", Version: "v"}, nil).Connect(ctx, ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cs.Close() }()

	// Alternate whose cursor drives the next page so both directions run.
	cursor, pages := "", 0
	for {
		want, err := cs.ListResources(ctx, &mcp.ListResourcesParams{Cursor: cursor})
		if err != nil {
			t.Fatal(err)
		}
		got, next, err := paginate(resources, func(r *mcp.Resource) string { return r.URI }, cursor)
		if err != nil {
			t.Fatal(err)
		}
		if (next == "") != (want.NextCursor == "") || decodeLastUID(t, next) != decodeLastUID(t, want.NextCursor) || len(got) != len(want.Resources) {
			t.Fatalf("page %d: got %d items, cursor %q; SDK %d items, cursor %q", pages, len(got), next, len(want.Resources), want.NextCursor)
		}
		for i := range got {
			if got[i].URI != want.Resources[i].URI {
				t.Fatalf("page %d item %d: %s, SDK %s", pages, i, got[i].URI, want.Resources[i].URI)
			}
		}
		pages++
		if next == "" {
			break
		}
		cursor = next
		if pages%2 == 0 {
			cursor = want.NextCursor
		}
	}
	if pages != 3 {
		t.Fatalf("pages = %d, want 3", pages)
	}

	var rpcErr *jsonrpc.Error
	if _, _, err := paginate(resources, func(r *mcp.Resource) string { return r.URI }, "not-a-cursor"); !errors.As(err, &rpcErr) || rpcErr.Code != jsonrpc.CodeInvalidParams {
		t.Fatalf("invalid cursor error = %v, want invalid params", err)
	}
}

func TestFilterContractsByScopesDoesNotAliasInput(t *testing.T) {
	in := contractsFor("a", "b", "c")
	out := filterContractsByScopes(in, []string{"api:c"})
	if len(out) != 1 || out[0].IR.APIID != "c" {
		t.Fatalf("filtered = %+v", out)
	}
	if in[0].IR.APIID != "a" || in[1].IR.APIID != "b" || in[2].IR.APIID != "c" {
		t.Fatalf("input slice was modified: %s %s %s", in[0].IR.APIID, in[1].IR.APIID, in[2].IR.APIID)
	}
}

func contractsFor(ids ...string) []contract.EffectiveContract {
	out := make([]contract.EffectiveContract, len(ids))
	for i, id := range ids {
		out[i] = contract.EffectiveContract{Environment: "prod", IR: &contract.CapabilityIR{APIID: id, SideEffect: "read"}}
	}
	return out
}

func decodeLastUID(t *testing.T, cursor string) string {
	t.Helper()
	if cursor == "" {
		return ""
	}
	raw, err := base64.URLEncoding.DecodeString(cursor)
	var tok pageToken
	if err != nil || gob.NewDecoder(bytes.NewReader(raw)).Decode(&tok) != nil {
		t.Fatalf("undecodable cursor %q", cursor)
	}
	return tok.LastUID
}
