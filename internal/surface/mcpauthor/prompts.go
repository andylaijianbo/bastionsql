package mcpauthor

import (
	"context"
	"fmt"
	"strings"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcptransport"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const draftPromptName = "draft_api_from_table"

// draftPrompt is shared by every request; it must not be mutated.
var draftPrompt = &mcp.Prompt{
	Name:        draftPromptName,
	Title:       "Draft an API from a table",
	Description: "Workflow to draft, debug and propose a read API over one table. Returns guidance only, no schema or data.",
	Arguments: []*mcp.PromptArgument{
		{Name: "datasourceId", Title: "Datasource", Description: "Datasource id; omit to pick one from bastion_author_list_datasources."},
		{Name: "table", Title: "Table", Description: "Table to expose, e.g. \"orders\"."},
		{Name: "apiId", Title: "API id", Description: "Id of the new or existing API, e.g. \"commerce-orders\"."},
		{Name: "env", Title: "Environment", Description: "Target environment for debug_run and the candidate; defaults to dev."},
	},
}

// draftPromptHandler builds the workflow from static text and the caller's
// own arguments; it reads no datasource or catalog data.
func draftPromptHandler(ctx context.Context, req *mcp.GetPromptRequest) (*mcp.GetPromptResult, error) {
	if actorFromContext(ctx) == nil {
		return nil, mcptransport.ProtocolError(ctx, "prompts/get", berr.New(berr.CodeUnauthenticated, "Missing or invalid author bearer token"))
	}
	ds := mcptransport.PromptArg(req, "datasourceId")
	dsRef := text.FirstNonEmpty(ds, "<datasourceId>")
	table := text.FirstNonEmpty(mcptransport.PromptArg(req, "table"), "<table>")
	apiID := text.FirstNonEmpty(mcptransport.PromptArg(req, "apiId"), "<apiId>")
	env := text.FirstNonEmpty(mcptransport.PromptArg(req, "env"), "dev")

	var b strings.Builder
	b.WriteString("Draft a BastionSQL read API over one table.\n" +
		"You cannot approve, activate or roll back releases; a human reviewer does that in the Control Plane. Your workflow ends with the acceptance report.\n\n" +
		"Rules:\n" +
		"- Use only datasource ids, table and column names returned by the tools. Never guess them.\n" +
		"- Write one SELECT with named parameters (:name), never string-built values. Declare each parameter in params and each returned column in fields.\n" +
		"- Keep the change scoped to this API. Follow the definition schema in the save_draft input schema.\n" +
		"- On isError, read the error code and message, fix the definition, and retry.\n\n" +
		"Steps:\n")
	if ds == "" {
		b.WriteString("1. Call bastion_author_list_datasources and pick a datasource whose status is connected.\n")
	} else {
		fmt.Fprintf(&b, "1. Use datasource %q (bastion_author_list_datasources lists the others).\n", ds)
	}
	fmt.Fprintf(&b, "2. Call bastion_author_introspect_schema {\"datasourceId\": %q} and find table %s and its columns.\n", dsRef, table)
	fmt.Fprintf(&b, "3. Call bastion_author_save_draft {\"apiId\": %q, \"definition\": {...}}. Example definition:\n", apiID)
	fmt.Fprintf(&b, "   {\"api\": {\"id\": %q, \"name\": \"...\", \"kind\": \"sql-read\", \"method\": \"GET\", \"path\": \"/v1/...\", \"dataSource\": %q},\n"+
		"    \"sql\": \"SELECT id, status FROM %s WHERE status = :status\",\n"+
		"    \"params\": [{\"name\": \"status\", \"type\": \"TEXT\", \"source\": \"QUERY\", \"required\": true}],\n"+
		"    \"fields\": [{\"name\": \"id\", \"type\": \"TEXT\", \"permission\": \"Allowed\"}, {\"name\": \"status\", \"type\": \"TEXT\", \"permission\": \"Allowed\"}]}\n",
		apiID, dsRef, table)
	fmt.Fprintf(&b, "4. Call bastion_author_debug_run {\"apiId\": ..., \"env\": %q, \"definition\": <same definition>, \"params\": {...}} and check the sample rows and timing.\n", env)
	fmt.Fprintf(&b, "5. Call bastion_author_propose_candidate {\"apiId\": ..., \"env\": %q, \"definition\": <same definition>}.\n", env)
	b.WriteString("6. Call bastion_author_run_acceptance {\"candidateId\": <candidate.id>} and report the result. A reviewer approves it in the Control Plane.\n")
	return &mcp.GetPromptResult{
		Description: draftPrompt.Description,
		Messages:    []*mcp.PromptMessage{{Role: "user", Content: &mcp.TextContent{Text: b.String()}}},
	}, nil
}
