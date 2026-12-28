package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/kernel/hash"
)

type ReleaseBatch struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Creator     string      `json:"creator"`
	RequestHash string      `json:"-"`
	CreatedAt   time.Time   `json:"createdAt"`
	Items       []BatchItem `json:"items"`
}

// BatchItem is one candidate of a release batch. The store fills the
// candidate columns and RiskJSON; governance derives the source and
// acceptance fields from the risk bundle it owns.
type BatchItem struct {
	RiskJSON          json.RawMessage `json:"-"`
	CandidateID       string          `json:"candidateId"`
	APIID             string          `json:"apiId"`
	State             string          `json:"state"`
	SourceEnvironment string          `json:"sourceEnvironment"`
	ReleaseNo         int             `json:"releaseNo"`
	BaseReleaseNo     int             `json:"baseReleaseNo"`
	SourceDatasource  string          `json:"sourceDataSource,omitempty"`
	TargetDatasource  string          `json:"targetDataSource,omitempty"`
	Passed            bool            `json:"passed"`
	Failure           string          `json:"failure,omitempty"`
}

// Grant review decisions. GrantRevoke also revokes the binding when the review is saved.
const (
	GrantRetain = "retain"
	GrantRevoke = "revoke"
	GrantRemind = "remind"
)

type GrantReview struct {
	ID          string    `json:"id"`
	BindingID   string    `json:"bindingId"`
	Fingerprint string    `json:"fingerprint"`
	Actor       string    `json:"actor"`
	Decision    string    `json:"decision"`
	Note        string    `json:"note"`
	CreatedAt   time.Time `json:"createdAt"`
}

// Bind reviews to both the grant and the exact deployed contract inspected by the reviewer.
func GrantFingerprint(b AccessBindingRecord, releaseNo int) string {
	raw, _ := json.Marshal(struct {
		Binding AccessBindingRecord
		Release int
	}{b, releaseNo})
	return hash.SHA256Hex(raw)
}

type GrantNotice struct {
	ID          string    `json:"id"`
	BindingID   string    `json:"bindingId"`
	ConsumerID  string    `json:"consumerId"`
	APIID       string    `json:"apiId"`
	Environment string    `json:"environment"`
	Message     string    `json:"message"`
	Actor       string    `json:"actor"`
	CreatedAt   time.Time `json:"createdAt"`
}
type TrendPoint struct {
	Day      string `json:"day"`
	Calls    int64  `json:"calls"`
	Failures int64  `json:"failures"`
	P95      *int   `json:"p95Ms"`
}
type InvocationTrends struct {
	Incomplete bool             `json:"incomplete"`
	Days       []TrendPoint     `json:"days"`
	Total      TrendPoint       `json:"total"`
	Denials    map[string]int64 `json:"denials"`
}

// ConsumerUsageRow is one consumer's aggregated traffic and cost within a
// reporting window. Rows are returned busiest first.
type ConsumerUsageRow struct {
	ConsumerID string           `json:"consumerId"`
	Requests   int64            `json:"requests"`
	Allowed    int64            `json:"allowed"`
	Denied     int64            `json:"denied"`
	Errors     int64            `json:"errors"`
	ErrorRate  float64          `json:"errorRate"`
	P95Ms      *int             `json:"p95Ms,omitempty"`
	Rows       int64            `json:"rows"`
	Bytes      int64            `json:"bytes"`
	AgentCalls int64            `json:"agentCalls"`
	Denials    map[string]int64 `json:"denials,omitempty"`
	Channels   map[string]int64 `json:"channels,omitempty"`
	LastSeen   *time.Time       `json:"lastSeen,omitempty"`
}
type acceptanceReleaseKey struct{ apiID, env string }

func WithAcceptanceRelease(ctx context.Context, r *ReleaseRecord) context.Context {
	return context.WithValue(ctx, acceptanceReleaseKey{r.APIID, r.Environment}, r)
}

// WithAcceptanceReleases pins the target versions of sibling APIs for a batch's
// acceptance run. Live traffic always resolves the published catalog.
func WithAcceptanceReleases(ctx context.Context, candidates []CandidateRecord) context.Context {
	for _, c := range candidates {
		ctx = WithAcceptanceRelease(ctx, &ReleaseRecord{APIID: c.APIID, Environment: c.Environment,
			ReleaseNo: c.BaseReleaseNo + 1, DefinitionJSON: c.DefinitionJSON, DefinitionHash: c.DefinitionHash})
	}
	return ctx
}

func AcceptanceRelease(ctx context.Context, apiID, env string) *ReleaseRecord {
	r, _ := ctx.Value(acceptanceReleaseKey{apiID, env}).(*ReleaseRecord)
	return r
}

type MissingAudit struct {
	Action   string `json:"action"`
	Resource string `json:"resource"`
}
type WorkbenchStore interface {
	MissingGovernanceAudit(context.Context) ([]MissingAudit, error)
	RecordInvocationGap(ctx context.Context, env string, first, last time.Time) error
	InvocationWindowIncomplete(ctx context.Context, env string, start, end time.Time) (bool, error)
	// CreateReleaseBatch stores the batch, its candidates and one
	// AuditCandidateProposed event per candidate in one transaction.
	CreateReleaseBatch(context.Context, ReleaseBatch, []CandidateRecord) error
	ReleaseBatches(context.Context, string) ([]ReleaseBatch, error)
	ActivateCandidates(context.Context, []CandidateRecord, string, string) error
	CommitRollback(context.Context, ReleaseRecord, int) error
	InvocationTrends(context.Context, time.Time, time.Time, string, string, string) (*InvocationTrends, error)
	ConsumerUsage(context.Context, time.Time, time.Time, string) ([]ConsumerUsageRow, error)
	ConsumerUsageSummary(context.Context, time.Time, time.Time, string) ([]ConsumerUsageRow, error)
	LastBindingActivity(context.Context, string, time.Time) (map[string]time.Time, error)
	LatestGrantReviews(context.Context, string) (map[string]GrantReview, error)
	SaveGrantReviews(context.Context, []GrantReview, []GrantNotice) error
	CreateGrantNotice(context.Context, GrantNotice) (bool, error)
	GrantNotices(context.Context, string, string) ([]GrantNotice, error)
	GrantNoticesByConsumers(context.Context, []string, string) (map[string][]GrantNotice, error)
}
