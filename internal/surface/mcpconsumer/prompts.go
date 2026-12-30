package mcpconsumer

import (
	"context"
	"fmt"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcptransport"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const explorePromptName = "explore_catalog"

// explorePrompt is shared by every caller; it must not be mutated.
var explorePrompt = &mcp.Prompt{
	Name:        explorePromptName,
	Title:       "Explore the API catalog",
	Description: "Step-by-step workflow to find, understand and call the governed APIs this credential may use. Returns guidance only, no catalog data.",
	Arguments: []*mcp.PromptArgument{
		{Name: "focus", Title: "Focus", Description: "Business goal, API id or keyword to look for, e.g. \"unpaid orders\"."},
		{Name: "env", Title: "Environment", Description: "Environment you intend to use (dev, test, staging, prod). Defaults to this connection's environment."},
	},
}

// explorePromptHandler builds the workflow from static text, the caller's
// own arguments and the connection's environment; it reads no catalog data.
func explorePromptHandler(direct bool) mcp.PromptHandler {
	return func(ctx context.Context, req *mcp.GetPromptRequest) (*mcp.GetPromptResult, error) {
		c := callerFromContext(ctx)
		if c == nil {
			return nil, mcptransport.ProtocolError(ctx, "prompts/get", errNoCaller())
		}
		focus := mcptransport.PromptArg(req, "focus")
		var b strings.Builder
		b.WriteString("Explore the BastionSQL API catalog and call only what the contract allows.\n")
		if focus != "" {
			fmt.Fprintf(&b, "Goal: %s\n", focus)
		}
		fmt.Fprintf(&b, "Environment: %s (set by the connection URL ?env=).\n", c.env)
		if want := mcptransport.PromptArg(req, "env"); want != "" && environment.Normalize(want) != c.env {
			fmt.Fprintf(&b, "You asked for %q, but this connection serves %s; reconnect with ?env=<environment> to use another one.\n", want, c.env)
		}
		b.WriteString("\nRules:\n" +
			"- Use only apiIds, parameter names and fields returned by the tools below. Never guess them.\n" +
			"- Writes (sideEffect other than \"read\") need an idempotencyKey; reuse it when retrying. " +
			"BASTION_WRITE_APPROVAL_REQUIRED means a reviewer must issue an approvalTicketId; pass it on the retry.\n" +
			"- On isError, read structuredContent.error: code, retryable and remediationHint say what to fix. Retry only when retryable is true.\n\n")
		if direct {
			b.WriteString("Steps (direct mode, one tool per API):\n" +
				"1. tools/list shows your authorized APIs as tools; follow nextCursor until it is empty.\n" +
				"2. Read the tool's inputSchema, or resource bastion://contracts/{env}/{apiId}, for parameters and limits.\n" +
				"3. Call the tool with its parameters. Add fields to return a subset; pass meta.nextCursor as cursor for the next page; mode \"dry-run\" validates without running.\n")
		} else {
			b.WriteString("Steps:\n" +
				"1. Call bastion_discover_apis (optionally {\"toolset\": \"<domain>\"}), or read resource bastion://catalog/summary.\n" +
				"2. Pick the API that matches the goal, then call bastion_describe_api {\"apiId\": \"<apiId>\"} for its params, effectiveFields and limits.\n" +
				"3. Call bastion_invoke_api {\"apiId\": \"<apiId>\", \"params\": {...}}. Add fields to return a subset; pass meta.nextCursor as cursor for the next page; mode \"dry-run\" validates without running.\n")
		}
		b.WriteString("4. Report results from data and meta (rowCount, truncated). Do not invent rows or fields that were not returned.\n")
		return &mcp.GetPromptResult{
			Description: explorePrompt.Description,
			Messages:    []*mcp.PromptMessage{{Role: "user", Content: &mcp.TextContent{Text: b.String()}}},
		}, nil
	}
}
