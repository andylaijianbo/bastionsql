package app_test

import (
	"context"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/andylaijianbo/bastionsql/v2/internal/cli/mcpstdio"
	bconfig "github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/demo"
)

// connectThroughBridge starts a stdio bridge to endpoint and connects the
// official MCP SDK client to it over in-memory pipes, as a desktop MCP client
// would launch `bastionsql mcp-stdio`.
func connectThroughBridge(t *testing.T, endpoint, token string) (*mcp.ClientSession, error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	clientToBridge, bridgeIn := io.Pipe()
	bridgeOut, bridgeToClient := io.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = mcpstdio.New(mcpstdio.Options{Endpoint: endpoint, Token: token}).Run(ctx, clientToBridge, bridgeToClient)
		_ = bridgeToClient.Close()
	}()
	t.Cleanup(func() {
		_ = bridgeIn.Close()
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("bridge did not stop after stdin closed")
		}
	})
	client := mcp.NewClient(&mcp.Implementation{Name: "stdio-test", Version: "test"}, nil)
	session, err := client.Connect(ctx, &mcp.IOTransport{Reader: bridgeOut, Writer: bridgeIn}, nil)
	if err == nil {
		t.Cleanup(func() { _ = session.Close() })
	}
	return session, err
}

func TestMCPStdioBridgeServesConsumerAndAuthorEndpoints(t *testing.T) {
	rt, _ := buildSeededTestApp(t, bconfig.RoleAll, "file:mcp_stdio_bridge?mode=memory&cache=shared")
	srv := httptest.NewServer(rt.Router)
	t.Cleanup(srv.Close)
	ctx := context.Background()

	consumer, err := connectThroughBridge(t, srv.URL+"/mcp?env=prod", demo.DemoConsumerAIToken)
	if err != nil {
		t.Fatalf("connect consumer through bridge: %v", err)
	}
	tools, err := consumer.ListTools(ctx, &mcp.ListToolsParams{})
	if err != nil || len(tools.Tools) != 3 {
		t.Fatalf("tools/list through bridge: err=%v tools=%v", err, tools)
	}
	res, err := consumer.CallTool(ctx, &mcp.CallToolParams{Name: "bastion_invoke_api", Arguments: map[string]any{"apiId": "commerce-orders", "params": map[string]any{"status": "paid"}}})
	if err != nil || res.IsError || res.StructuredContent == nil {
		t.Fatalf("invoke through bridge: err=%v result=%+v", err, res)
	}

	author, err := connectThroughBridge(t, srv.URL+"/mcp-author", demo.DemoAuthorToken)
	if err != nil {
		t.Fatalf("connect author through bridge: %v", err)
	}
	if at, err := author.ListTools(ctx, &mcp.ListToolsParams{}); err != nil || len(at.Tools) != 6 {
		t.Fatalf("author tools/list through bridge: err=%v tools=%v", err, at)
	}

	// An auth failure must reach the client as an error for its own request,
	// not hang: the server replies with id null and the bridge restores it.
	if _, err := connectThroughBridge(t, srv.URL+"/mcp?env=prod", "bsql_c_not_a_real_token"); err == nil || !strings.Contains(err.Error(), "BASTION_UNAUTHENTICATED") {
		t.Fatalf("connecting with a bad token must fail with BASTION_UNAUTHENTICATED, got %v", err)
	}
}
