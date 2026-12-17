package governance

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
)

const applicationSmokeAction = "release.application_smoke"

type SmokeRequest struct {
	ConsumerID     string   `json:"consumerId"`
	ExpectedFields []string `json:"expectedFields"`
	HTTPTraceID    string   `json:"httpTraceId"`
	MCPTraceID     string   `json:"mcpTraceId"`
}

type SmokeChannel struct {
	TraceID   string    `json:"traceId"`
	CalledAt  time.Time `json:"calledAt"`
	Fields    []string  `json:"fields"`
	Rows      int       `json:"rows"`
	ErrorCode string    `json:"errorCode,omitempty"`
	Passed    bool      `json:"passed"`
}

type ApplicationSmoke struct {
	ConsumerID     string       `json:"consumerId"`
	Environment    string       `json:"environment"`
	ReleaseNo      int          `json:"releaseNo"`
	DefinitionHash string       `json:"definitionHash"`
	ExpectedFields []string     `json:"expectedFields"`
	HTTP           SmokeChannel `json:"http"`
	MCP            SmokeChannel `json:"mcp"`
	Passed         bool         `json:"passed"`
}

// The verifier accepts trace references, never credentials, response bodies
// or a caller-supplied pass/fail flag.
func (s *Service) RecordApplicationSmoke(ctx context.Context, actor *store.AccountRecord, id string, in SmokeRequest) (*ApplicationSmoke, error) {
	if !s.HasPermission(ctx, actor, rbac.PermAPIApprove) && !s.HasPermission(ctx, actor, rbac.PermAPIEdit) {
		return nil, berr.New(berr.CodeForbidden, "Author or reviewer permission required")
	}
	if in.ConsumerID == "" || len(in.ExpectedFields) == 0 || in.HTTPTraceID == "" || in.MCPTraceID == "" || in.HTTPTraceID == in.MCPTraceID {
		return nil, berr.New(berr.CodeValidationFailed, "An application, expected fields and two distinct smoke trace IDs are required")
	}
	fields := slices.Clone(in.ExpectedFields)
	for i, f := range fields {
		fields[i] = strings.TrimSpace(f)
		if fields[i] == "" {
			return nil, berr.New(berr.CodeValidationFailed, "Expected field names must be nonempty")
		}
	}
	slices.Sort(fields)
	c, err := s.getCandidateOrErr(ctx, id)
	if err != nil {
		return nil, err
	}
	if c.State != store.CandidateActivated {
		return nil, berr.New(berr.CodeValidationFailed, "Publish the candidate before verifying application calls")
	}
	rel, err := s.store.GetReleaseVersion(ctx, c.APIID, c.Environment, c.BaseReleaseNo+1)
	if err != nil {
		return nil, err
	}
	if rel == nil || rel.CandidateID != id || rel.DefinitionHash != c.DefinitionHash {
		return nil, berr.New(berr.CodeApprovalStale, "The published release does not match the candidate")
	}
	out := &ApplicationSmoke{ConsumerID: in.ConsumerID, Environment: c.Environment, ReleaseNo: rel.ReleaseNo, DefinitionHash: rel.DefinitionHash, ExpectedFields: slices.Compact(fields)}
	if out.HTTP, err = s.checkSmokeTrace(ctx, rel, in.ConsumerID, store.ChannelHTTP, in.HTTPTraceID, out.ExpectedFields); err != nil {
		return nil, err
	}
	if out.MCP, err = s.checkSmokeTrace(ctx, rel, in.ConsumerID, store.ChannelMCP, in.MCPTraceID, out.ExpectedFields); err != nil {
		return nil, err
	}
	out.Passed = out.HTTP.Passed && out.MCP.Passed
	raw, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	_, err = s.store.AppendAudit(ctx, audit.Event{ActorID: actor.ID, Action: applicationSmokeAction, ResourceType: "candidate", ResourceID: id,
		Summary: "Verified deployed HTTP and MCP calls for " + in.ConsumerID, MetadataJSON: string(raw)})
	return out, err
}

func (s *Service) checkSmokeTrace(ctx context.Context, rel *store.ReleaseRecord, app, channel, trace string, expected []string) (SmokeChannel, error) {
	var out SmokeChannel
	rows, err := s.store.ListInvocationsByTrace(ctx, trace, rel.APIID, 2)
	if err != nil {
		return out, err
	}
	if len(rows) == 0 {
		return out, berr.New(berr.CodeNotFound, fmt.Sprintf("%s smoke trace has not been recorded", channel))
	}
	call := rows[0]
	if len(rows) != 1 || call.Channel != store.SmokeChannel(channel) || call.ConsumerID != app || call.ReleaseNo != rel.ReleaseNo || call.Environment != rel.Environment {
		return out, berr.New(berr.CodeValidationFailed, fmt.Sprintf("%s trace does not identify one smoke call for this application and release", channel))
	}
	fields := slices.Clone(call.ReturnedFields)
	slices.Sort(fields)
	return SmokeChannel{TraceID: trace, CalledAt: call.CreatedAt, Fields: fields, Rows: call.RowCount, ErrorCode: call.ErrorCode,
		Passed: call.Outcome == "allow" && call.RowCount > 0 && slices.Equal(fields, expected)}, nil
}
