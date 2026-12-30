package mcptransport

import (
	"context"
	"encoding/json"

	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
)

// StartToolSpan opens the "mcp.tool <name>" span for one tools/call. Pass the
// tool result to the returned function, typically from a defer; a result with
// isError: true ends the span as an error carrying the result's code.
func StartToolSpan(ctx context.Context, surface, toolName string) (context.Context, func(result map[string]any)) {
	if !observability.Tracing(ctx) {
		return ctx, func(map[string]any) {}
	}
	ctx, end := observability.StartSpan(ctx, "mcp.tool "+toolName, map[string]any{
		"mcp.tool.name": toolName,
		"mcp.surface":   surface,
	})
	return ctx, func(result map[string]any) {
		if isErr, _ := result["isError"].(bool); !isErr && result != nil {
			end(200, nil)
			return
		}
		end(500, map[string]any{observability.AttrErrorCode: toolErrorCode(result)})
	}
}

// toolErrorCode extracts the code from either ToolError shape: the
// remediation block (includeTrace) or the JSON-encoded BastionError text.
func toolErrorCode(result map[string]any) string {
	if rem, ok := result["remediation"].(map[string]any); ok {
		if code, _ := rem["code"].(string); code != "" {
			return code
		}
	}
	if content, ok := result["content"].([]map[string]any); ok && len(content) > 0 {
		if txt, _ := content[0]["text"].(string); txt != "" {
			var body struct {
				Code string `json:"code"`
			}
			if json.Unmarshal([]byte(txt), &body) == nil && body.Code != "" {
				return body.Code
			}
		}
	}
	return "ERROR"
}
