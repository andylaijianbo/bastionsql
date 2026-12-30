package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
)

type DomainEvent struct {
	// ID is assigned once at publish time and is identical on every replica,
	// so webhook delivery can be de-duplicated across instances.
	ID          string         `json:"id,omitempty"`
	Type        string         `json:"type"`
	APIID       string         `json:"apiId,omitempty"`
	ConsumerID  string         `json:"consumerId,omitempty"`
	Environment string         `json:"environment,omitempty"`
	Payload     map[string]any `json:"payload,omitempty"`
	EmittedAt   time.Time      `json:"emittedAt"`
}

// EnsureID assigns a random event ID when the publisher has not set one.
func (ev *DomainEvent) EnsureID() {
	if ev.ID == "" {
		ev.ID = ids.New("evt_", 16)
	}
}

type EventBus interface {
	Publish(ctx context.Context, ev DomainEvent) error
	Subscribe(ctx context.Context) (<-chan DomainEvent, error)
	Close() error
}

// MigrationStatus reports the schema state a store reached. It is dialect
// neutral so readiness handlers and the composition root never import a
// concrete store package to name it.
type MigrationStatus struct {
	Dialect           string `json:"dialect"`
	MigrationsApplied int    `json:"migrationsApplied"`
	LatestVersion     string `json:"latestVersion"`
}

// StorageTimeFmt is the canonical textual timestamp layout persisted by SQL
// stores that cannot bind time.Time directly.
const StorageTimeFmt = "2006-01-02T15:04:05.000000000Z"

// ParseTime decodes a value scanned from a SQL timestamp column. The second
// result reports a usable value; the third reports an unrecognised non-empty
// value so callers can distinguish NULL from corruption.
func ParseTime(src any) (time.Time, bool, bool) {
	switch v := src.(type) {
	case nil:
		return time.Time{}, false, false
	case time.Time:
		return v.UTC(), true, false
	case string:
		if v == "" {
			return time.Time{}, false, false
		}
		for _, l := range []string{time.RFC3339Nano, "2006-01-02 15:04:05"} {
			if ts, err := time.Parse(l, v); err == nil {
				return ts.UTC(), true, false
			}
		}
		return time.Time{}, false, true
	case []byte:
		return ParseTime(string(v))
	default:
		return time.Time{}, false, true
	}
}

type DatasourceRecord struct {
	ID                  string    `json:"id"`
	Name                string    `json:"name"`
	Dialect             string    `json:"dialect"`
	Environment         string    `json:"environment"`
	EncryptedConnection string    `json:"-"`
	Status              string    `json:"status"`
	OwnerTeam           string    `json:"ownerTeam,omitempty"`
	CreatedAt           time.Time `json:"createdAt"`
	UpdatedAt           time.Time `json:"updatedAt"`
}

type DatasourceConnection struct {
	ConnectionString string         `json:"connectionString,omitempty"`
	Host             string         `json:"host,omitempty"`
	Port             int            `json:"port,omitempty"`
	Database         string         `json:"database,omitempty"`
	User             string         `json:"user,omitempty"`
	Password         string         `json:"password,omitempty"`
	SSL              *DatasourceSSL `json:"ssl,omitempty"`
	RawPath          string         `json:"path,omitempty"`
}

type DatasourceSSL struct {
	Enabled            bool   `json:"enabled,omitempty"`
	Mode               string `json:"mode,omitempty"`
	CA                 string `json:"ca,omitempty"`
	Cert               string `json:"cert,omitempty"`
	Key                string `json:"key,omitempty"`
	ServerName         string `json:"servername,omitempty"`
	RejectUnauthorized *bool  `json:"rejectUnauthorized,omitempty"`
}

type APIRecord struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	OwnerTeam       string `json:"ownerTeam,omitempty"`
	OwnerID         string `json:"ownerId,omitempty"`
	ActiveReleaseNo int    `json:"activeReleaseNo"`
	AcceptanceCases string `json:"acceptanceCasesJson"`
	// DraftDefinitionJSON is the last saved authoring draft. It is kept apart
	// from releases so authors can reopen their work before anything is
	// proposed, approved, or activated.
	DraftDefinitionJSON json.RawMessage `json:"draftDefinition,omitempty"`
	DraftUpdatedBy      string          `json:"draftUpdatedBy,omitempty"`
	DraftUpdatedAt      *time.Time      `json:"draftUpdatedAt,omitempty"`
	CreatedAt           time.Time       `json:"createdAt"`
	UpdatedAt           time.Time       `json:"updatedAt"`
}

type ReleaseRecord struct {
	APIID          string          `json:"apiId"`
	ReleaseNo      int             `json:"releaseNo"`
	Environment    string          `json:"environment"`
	CandidateID    string          `json:"candidateId,omitempty"`
	DefinitionJSON json.RawMessage `json:"definition"`
	DefinitionHash string          `json:"definitionHash"`
	CreatedBy      string          `json:"createdBy"`
	CreatedAt      time.Time       `json:"createdAt"`
}

type ConsumerRecord struct {
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Kind         string     `json:"kind"`
	Team         string     `json:"team,omitempty"`
	AllowedCIDRs []string   `json:"allowedCidrs,omitempty"`
	Status       string     `json:"status"`
	RevokedAt    *time.Time `json:"revokedAt,omitempty"`
	CreatedAt    time.Time  `json:"createdAt"`
	UpdatedAt    time.Time  `json:"updatedAt"`
}

type WebhookRecord struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	URL       string    `json:"url"`
	Events    []string  `json:"events"`
	Secret    string    `json:"-"`
	HasSecret bool      `json:"hasSecret"`
	Enabled   bool      `json:"enabled"`
	CreatedBy string    `json:"createdBy"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// WebhookDeliveryRecord is the cross-replica lease for one webhook/event pair.
type WebhookDeliveryRecord struct {
	DeliveryKey string
	WebhookID   string
	EventID     string
	EventType   string
	Owner       string
}

// WebhookOutboxRecord is a durably persisted domain event waiting for async
// webhook delivery. Replicas claim due rows with a lease so bursts, restarts,
// and failovers never drop events.
type WebhookOutboxRecord struct {
	ID            string
	EventType     string
	APIID         string
	ResourceID    string
	PayloadJSON   string
	Status        string
	Attempts      int
	NextAttemptAt time.Time
	LeaseOwner    string
	LeaseUntil    *time.Time
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

type ConsumerCredentialRecord struct {
	ID         string     `json:"id"`
	ConsumerID string     `json:"consumerId"`
	Name       string     `json:"name"`
	Prefix     string     `json:"prefix"`
	SecretHash string     `json:"-"`
	RevokedAt  *time.Time `json:"revokedAt,omitempty"`
	ExpiresAt  *time.Time `json:"expiresAt,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
}

type AccountRecord struct {
	ID                  string     `json:"id"`
	Name                string     `json:"name"`
	Kind                string     `json:"kind"`
	Roles               []string   `json:"roles"`
	Team                string     `json:"team,omitempty"`
	Department          string     `json:"department,omitempty"`
	Region              string     `json:"region,omitempty"`
	Status              string     `json:"status"`
	PasswordHash        string     `json:"-"`
	TokensRevokedBefore *time.Time `json:"tokensRevokedBefore,omitempty"`
	ExternalID          string     `json:"externalId,omitempty"`
	ManagedBy           string     `json:"managedBy,omitempty"`
	CreatedAt           time.Time  `json:"createdAt"`
	UpdatedAt           time.Time  `json:"updatedAt"`
}

type SCIMGroupRecord struct {
	ID          string    `json:"id"`
	ExternalID  string    `json:"externalId,omitempty"`
	DisplayName string    `json:"displayName"`
	Members     []string  `json:"members"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

type AuthorTokenRecord struct {
	ID        string     `json:"id"`
	AccountID string     `json:"accountId"`
	Name      string     `json:"name"`
	Prefix    string     `json:"prefix"`
	TokenHash string     `json:"-"`
	RevokedAt *time.Time `json:"revokedAt,omitempty"`
	ExpiresAt *time.Time `json:"expiresAt,omitempty"`
	CreatedAt time.Time  `json:"createdAt"`
}

type AccessBindingRecord struct {
	ID                  string     `json:"id"`
	ConsumerID          string     `json:"consumerId"`
	APIID               string     `json:"apiId"`
	Environment         string     `json:"environment"`
	AllowedFields       []string   `json:"allowedFields"`
	RateLimitPerMin     int        `json:"rateLimitPerMin"`
	DailyRequestQuota   int        `json:"dailyRequestQuota,omitempty"`
	MonthlyRequestQuota int        `json:"monthlyRequestQuota,omitempty"`
	MaxRowsPerRequest   int        `json:"maxRowsPerRequest,omitempty"`
	DailyRowBudget      int64      `json:"dailyRowBudget,omitempty"`
	MonthlyRowBudget    int64      `json:"monthlyRowBudget,omitempty"`
	DailyByteBudget     int64      `json:"dailyByteBudget,omitempty"`
	ApprovedBy          string     `json:"approvedBy"`
	RevokedAt           *time.Time `json:"revokedAt,omitempty"`
	ExpiresAt           *time.Time `json:"expiresAt,omitempty"`
	CreatedAt           time.Time  `json:"createdAt"`
}

func (b *AccessBindingRecord) ActiveAt(now time.Time) bool {
	return b != nil && b.RevokedAt == nil && (b.ExpiresAt == nil || now.Before(*b.ExpiresAt))
}

type AccessRequestRecord struct {
	RequestedExpiresAt *time.Time `json:"requestedExpiresAt,omitempty"`
	ID                 string     `json:"id"`
	ConsumerID         string     `json:"consumerId"`
	APIID              string     `json:"apiId"`
	Environment        string     `json:"environment"`
	RequestedFields    []string   `json:"requestedFields"`
	RateLimitPerMin    int        `json:"rateLimitPerMin"`
	Reason             string     `json:"reason,omitempty"`
	State              string     `json:"state"`
	RequestedBy        string     `json:"requestedBy"`
	ReviewedBy         string     `json:"reviewedBy,omitempty"`
	ReviewComment      string     `json:"reviewComment,omitempty"`
	BindingID          string     `json:"bindingId,omitempty"`
	CreatedAt          time.Time  `json:"createdAt"`
	UpdatedAt          time.Time  `json:"updatedAt"`
	ReviewedAt         *time.Time `json:"reviewedAt,omitempty"`
}

type BindingFilter struct{ ConsumerID, APIID, Environment string }

type WriteTicketRecord struct {
	ID               string     `json:"id"`
	APIID            string     `json:"apiId"`
	Environment      string     `json:"environment"`
	MaxEstimatedRows int        `json:"maxEstimatedRows"`
	RequestedBy      string     `json:"requestedBy"`
	ApprovedBy       string     `json:"approvedBy"`
	Reason           string     `json:"reason"`
	ExpiresAt        *time.Time `json:"expiresAt,omitempty"`
	ConsumedAt       *time.Time `json:"consumedAt,omitempty"`
	CreatedAt        time.Time  `json:"createdAt"`
}

type WriteTicketFilter struct {
	APIID       string
	Environment string
	State       string
}

// DeviceCodeRecord is one device authorization flow. Status is pending,
// approved, or denied. Token holds the raw author token and is encrypted at
// rest by the store.
type DeviceCodeRecord struct {
	DeviceCode string
	UserCode   string
	Status     string
	ExpiresAt  time.Time
	AccountID  string
	Token      string
}

// OAuthClientRecord is a dynamically registered OAuth client persisted so
// registrations survive restarts and work across replicas.
type OAuthClientRecord struct {
	ClientID     string
	SecretHash   string
	AuthMethod   string
	Name         string
	RedirectURIs []string
	CreatedAt    time.Time
	ExpiresAt    time.Time
}

// OAuthCodeRecord is a hashed, single-use OAuth authorization code.
type OAuthCodeRecord struct {
	CodeHash    string
	ClientID    string
	ConsumerID  string
	AccountID   string
	RedirectURI string
	Challenge   string
	Scopes      []string
	Resource    string
	CreatedAt   time.Time
	ExpiresAt   time.Time
}

// OAuthRefreshTokenRecord is an OAuth refresh token tracked by token_hash, with
// its rotation lineage (family_id) and per-row use/revocation markers.
type OAuthRefreshTokenRecord struct {
	TokenHash  string
	FamilyID   string
	ClientID   string
	ConsumerID string
	AccountID  string
	Resource   string
	Scopes     []string
	CreatedAt  time.Time
	ExpiresAt  time.Time
	UsedAt     *time.Time
	RevokedAt  *time.Time
}

// OAuthConsentRecord is a hashed, single-use OAuth consent prompt bound to one
// signed-in account.
type OAuthConsentRecord struct {
	TokenHash   string
	AccountID   string
	ClientID    string
	ClientName  string
	ConsumerID  string
	RedirectURI string
	Challenge   string
	Scopes      []string
	Resource    string
	State       string
	CreatedAt   time.Time
	ExpiresAt   time.Time
}

// OIDCStateRecord is a hashed, single-use browser OIDC login state entry.
type OIDCStateRecord struct {
	StateHash   string
	Nonce       string
	Verifier    string
	RedirectURI string
	CreatedAt   time.Time
	ExpiresAt   time.Time
}

type InvocationRecord struct {
	ID             string    `json:"id"`
	ConsumerID     string    `json:"consumerId,omitempty"`
	BindingID      string    `json:"bindingId,omitempty"`
	APIID          string    `json:"apiId"`
	ReleaseNo      int       `json:"releaseNo"`
	Environment    string    `json:"environment"`
	Channel        string    `json:"channel"`
	Outcome        string    `json:"outcome"`
	ErrorCode      string    `json:"errorCode,omitempty"`
	DurationMs     int       `json:"durationMs"`
	RowCount       int       `json:"rowCount"`
	ResponseBytes  int64     `json:"responseBytes"`
	AgentSessionID string    `json:"agentSessionId,omitempty"`
	ReturnedFields []string  `json:"returnedFields"`
	ParamHash      string    `json:"paramHash"`
	TraceID        string    `json:"traceId"`
	CreatedAt      time.Time `json:"createdAt"`
}

var ErrEditLockHeld = errorsError("BASTION_LOCK_HELD")
var ErrNotFound = errorsError("BASTION_NOT_FOUND")

// ErrRenewalPending is returned by CreateAccessRequest when the binding
// already has a pending renewal request.
var ErrRenewalPending = errorsError("BASTION_RENEWAL_PENDING")

// ErrConsentAccountMismatch is returned by ConsumeOAuthConsent when the consent
// token exists and is unexpired but belongs to a different account.
var ErrConsentAccountMismatch = errorsError("BASTION_CONSENT_ACCOUNT_MISMATCH")

type ComponentRecord struct {
	ID          string          `json:"id"`
	Kind        string          `json:"kind"`
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	SpecJSON    json.RawMessage `json:"spec"`
	CreatedBy   string          `json:"createdBy"`
	CreatedAt   time.Time       `json:"createdAt"`
	UpdatedAt   time.Time       `json:"updatedAt"`
}

type RoleRecord struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Description string    `json:"description,omitempty"`
	Permissions []string  `json:"permissions"`
	CreatedBy   string    `json:"createdBy"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

type errorsError string

func (e errorsError) Error() string { return string(e) }

type CandidateRecord struct {
	ID             string          `json:"id"`
	APIID          string          `json:"apiId"`
	Environment    string          `json:"environment"`
	BaseReleaseNo  int             `json:"baseReleaseNo"`
	State          string          `json:"state"`
	ProposedBy     string          `json:"proposedBy"`
	ProposedVia    string          `json:"proposedVia"`
	DefinitionJSON json.RawMessage `json:"definition"`
	DefinitionHash string          `json:"definitionHash"`
	PolicyHash     string          `json:"policyHash"`
	RiskJSON       json.RawMessage `json:"risk"`
	// AcceptanceCases is the case set frozen when the candidate was proposed.
	// Re-running acceptance must use this snapshot, not the current draft.
	AcceptanceCases string    `json:"acceptanceCasesJson"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

type ApprovalRecord struct {
	ID             string    `json:"id"`
	CandidateID    string    `json:"candidateId"`
	APIID          string    `json:"apiId"`
	Environment    string    `json:"environment"`
	DefinitionHash string    `json:"definitionHash"`
	PolicyHash     string    `json:"policyHash"`
	BaseReleaseNo  int       `json:"baseReleaseNo"`
	ReviewerID     string    `json:"reviewerId"`
	Decision       string    `json:"decision"`
	Comment        string    `json:"comment"`
	CreatedAt      time.Time `json:"createdAt"`
}

type EditLockRecord struct {
	APIID      string    `json:"apiId"`
	HolderID   string    `json:"holderId"`
	HolderName string    `json:"holderName"`
	ExpiresAt  time.Time `json:"expiresAt"`
	UpdatedAt  time.Time `json:"updatedAt"`
}

type SessionRecord struct {
	ID        string    `json:"id"`
	AccountID string    `json:"accountId"`
	CSRFToken string    `json:"csrfToken"`
	ExpiresAt time.Time `json:"expiresAt"`
	CreatedAt time.Time `json:"createdAt"`
}

type LifecycleStore interface {
	Dialect() string
	Ping(ctx context.Context) error
	Close() error
	// The domain counters advance only when their respective caches must
	// reload.
	CatalogMutationSeq() uint64
	AccessMutationSeq() uint64
	DatasourceMutationSeq() uint64
	WebhookMutationSeq() uint64
	RoleMutationSeq() uint64
	EventBus() EventBus
}

type CatalogStore interface {
	UpsertDatasource(ctx context.Context, rec DatasourceRecord, conn DatasourceConnection) error
	GetDatasource(ctx context.Context, id string) (*DatasourceRecord, *DatasourceConnection, error)
	ListDatasources(ctx context.Context) ([]DatasourceRecord, error)
	ReEncryptAllDatasources(ctx context.Context) (int, error)
	UpsertAPI(ctx context.Context, api APIRecord) error
	PutAPIDraft(ctx context.Context, api APIRecord, createOnly bool) (*APIRecord, error)
	AppendAcceptanceCase(ctx context.Context, apiID, name string, testCase json.RawMessage) (bool, error)
	SaveAPIDraft(ctx context.Context, apiID string, def json.RawMessage, updatedBy string) error
	GetAPI(ctx context.Context, id string) (*APIRecord, error)
	ListAPIs(ctx context.Context) ([]APIRecord, error)
	CreateRelease(ctx context.Context, rel ReleaseRecord) error
	GetActiveRelease(ctx context.Context, apiID, env string) (*ReleaseRecord, error)
	ListActiveReleases(ctx context.Context) ([]ReleaseRecord, error)
	ListReleases(ctx context.Context, apiID, env string) ([]ReleaseRecord, error)
	GetReleaseVersion(ctx context.Context, apiID, env string, releaseNo int) (*ReleaseRecord, error)
	AcquireEditLock(ctx context.Context, apiID, holderID, holderName string, ttl time.Duration) (*EditLockRecord, error)
	GetEditLock(ctx context.Context, apiID string) (*EditLockRecord, error)
	ReleaseEditLock(ctx context.Context, apiID, holderID string, force bool) error
	UpsertComponent(ctx context.Context, c ComponentRecord) error
	GetComponent(ctx context.Context, id string) (*ComponentRecord, error)
	ListComponents(ctx context.Context, kind string) ([]ComponentRecord, error)
	DeleteComponent(ctx context.Context, id string) error
}

type GovernanceStore interface {
	// CreateCandidate stores the candidate and its AuditCandidateProposed
	// event, with details as metadata, in one transaction.
	CreateCandidate(ctx context.Context, cand CandidateRecord, details map[string]any) error
	GetCandidate(ctx context.Context, id string) (*CandidateRecord, error)
	ListCandidates(ctx context.Context, apiID string) ([]CandidateRecord, error)
	UpdateCandidateState(ctx context.Context, id, state string, riskJSON json.RawMessage) error
	ReviewCandidate(ctx context.Context, approval ApprovalRecord, required int) (string, error)
	ListApprovals(ctx context.Context, candidateID string) ([]ApprovalRecord, error)
	UpsertBinding(ctx context.Context, b AccessBindingRecord) error
	GetBinding(ctx context.Context, consumerID, apiID, env string) (*AccessBindingRecord, error)
	ListBindings(ctx context.Context, filter BindingFilter) ([]AccessBindingRecord, error)
	RevokeBinding(ctx context.Context, id, actor string) error
	CreateAccessRequest(ctx context.Context, req AccessRequestRecord) error
	GetAccessRequest(ctx context.Context, id string) (*AccessRequestRecord, error)
	ListAccessRequests(ctx context.Context, state string) ([]AccessRequestRecord, error)
	DecideAccessRequest(ctx context.Context, id, state, reviewer, comment string) (*AccessRequestRecord, *AccessBindingRecord, error)
	CreateWriteTicket(ctx context.Context, ticket WriteTicketRecord) error
	GetWriteTicket(ctx context.Context, id string) (*WriteTicketRecord, error)
	ListWriteTickets(ctx context.Context, filter WriteTicketFilter) ([]WriteTicketRecord, error)
	ApproveWriteTicket(ctx context.Context, id, approverID string, expiresAt time.Time, allowSelfApproval bool) error
	RevokeWriteTicket(ctx context.Context, id string) error
	ConsumeWriteTicket(ctx context.Context, id string) error
	ReleaseWriteTicket(ctx context.Context, id string) error
	ClaimAlertDedup(ctx context.Context, key string, expiresAt time.Time) (bool, error)
	PruneWriteIdempotency(ctx context.Context, before time.Time) (int64, error)
	PruneExpiredCounterWindows(ctx context.Context, now time.Time) (int64, error)
}

type ConsumerStore interface {
	UpsertConsumer(ctx context.Context, c ConsumerRecord) error
	GetConsumer(ctx context.Context, id string) (*ConsumerRecord, error)
	ListConsumers(ctx context.Context) ([]ConsumerRecord, error)
	CreateConsumerCredential(ctx context.Context, cred ConsumerCredentialRecord) error
	RevokeConsumerCredential(ctx context.Context, id, actor string) error
	// ListAllConsumerCredentials returns every credential in one query, for lists that show all consumers.
	ListAllConsumerCredentials(ctx context.Context) ([]ConsumerCredentialRecord, error)
	// AuthenticateConsumerCredential resolves an active credential hash to its
	// consumer and the credential's expiry.
	AuthenticateConsumerCredential(ctx context.Context, secretHash string) (*ConsumerRecord, *time.Time, error)
}

type IAMStore interface {
	UpsertAccount(ctx context.Context, acc AccountRecord) error
	GetAccount(ctx context.Context, id string) (*AccountRecord, error)
	GetAccountByNameFold(ctx context.Context, name string) (*AccountRecord, error)
	GetAccountByExternalID(ctx context.Context, externalID string) (*AccountRecord, error)
	ListAccountsByIDs(ctx context.Context, ids []string) (map[string]AccountRecord, error)
	CountActivePlatformAdmins(ctx context.Context) (int, error)
	ListAccounts(ctx context.Context) ([]AccountRecord, error)
	CreateAuthorToken(ctx context.Context, tok AuthorTokenRecord) error
	ListAuthorTokens(ctx context.Context, accountID string) ([]AuthorTokenRecord, error)
	RevokeAuthorToken(ctx context.Context, id, actor string) error
	AuthenticateAuthorByTokenHash(ctx context.Context, tokenHash string) (*AccountRecord, error)
	CreateSession(ctx context.Context, sess SessionRecord) error
	GetSession(ctx context.Context, id string) (*SessionRecord, error)
	DeleteSession(ctx context.Context, id string) error
	UpsertRole(ctx context.Context, r RoleRecord) error
	ListRoles(ctx context.Context) ([]RoleRecord, error)
	DeleteRole(ctx context.Context, id string) error
	RevokeAccountAccess(ctx context.Context, accountID, actorID string, at time.Time) error
}

type SCIMStore interface {
	UpsertSCIMGroup(ctx context.Context, rec SCIMGroupRecord) error
	GetSCIMGroup(ctx context.Context, id string) (*SCIMGroupRecord, error)
	GetSCIMGroupByDisplayName(ctx context.Context, name string) (*SCIMGroupRecord, error)
	ListSCIMGroups(ctx context.Context) ([]SCIMGroupRecord, error)
	DeleteSCIMGroup(ctx context.Context, id string) error
	ReplaceSCIMGroupMembers(ctx context.Context, groupID string, memberIDs []string) error
	ListAccountSCIMGroups(ctx context.Context, accountID string) ([]SCIMGroupRecord, error)
	ListAccountSCIMGroupRefs(ctx context.Context, accountIDs []string) (map[string][]SCIMGroupRecord, error)
}

type WebhookStore interface {
	UpsertWebhook(ctx context.Context, w WebhookRecord) error
	GetWebhook(ctx context.Context, id string) (*WebhookRecord, error)
	ListWebhooks(ctx context.Context) ([]WebhookRecord, error)
	ListEnabledWebhooksWithSecrets(ctx context.Context) ([]WebhookRecord, error)
	DeleteWebhook(ctx context.Context, id string) error
	// Webhook deliveries are claimed with a lease so that replicas receiving
	// the same domain event deliver it exactly once per hook.
	ClaimWebhookDelivery(ctx context.Context, rec WebhookDeliveryRecord, now, leaseUntil time.Time) (bool, error)
	CompleteWebhookDelivery(ctx context.Context, deliveryKey, owner, status string, now time.Time) error
	PruneWebhookDeliveries(ctx context.Context, before time.Time) (int, error)
	// Durable webhook outbox persists domain events before async delivery so
	// queue spikes, restarts, and replica failovers never drop events.
	EnqueueWebhookOutbox(ctx context.Context, rec WebhookOutboxRecord) error
	ClaimWebhookOutbox(ctx context.Context, owner string, now, leaseUntil time.Time, limit int) ([]WebhookOutboxRecord, error)
	CompleteWebhookOutbox(ctx context.Context, id, owner string, now time.Time) error
	RescheduleWebhookOutbox(ctx context.Context, id, owner string, attempts int, nextAttemptAt time.Time, failed bool, now time.Time) error
	PruneWebhookOutbox(ctx context.Context, before time.Time) (int64, error)
}

type InvocationStore interface {
	RecordInvocationsBatch(ctx context.Context, batch []InvocationRecord) error
	ListInvocationsByTrace(ctx context.Context, traceID, apiID string, limit int) ([]InvocationRecord, error)
	ListRecentConsumers(ctx context.Context, apiID, env string, since time.Time) ([]string, error)
	// PurgeInvocations deletes at most batch invocation rows older than before
	// and returns the number removed. Audit events are retained separately.
	PurgeInvocations(ctx context.Context, before time.Time, batch int) (int, error)
}

type AuthStateStore interface {
	// Device authorization codes are stored in the metadata store so the flow
	// survives restarts and works across replicas. Tokens are sealed at rest.
	CreateDeviceCode(ctx context.Context, rec DeviceCodeRecord) error
	CountPendingDeviceCodes(ctx context.Context, now time.Time) (int, error)
	PruneDeviceCodes(ctx context.Context, now time.Time) error
	FindPendingDeviceCode(ctx context.Context, userCode string, now time.Time) (*DeviceCodeRecord, error)
	ResolveDeviceCode(ctx context.Context, userCode, status, accountID, token string, now time.Time) (bool, error)
	ConsumeDeviceCode(ctx context.Context, deviceCode string, now time.Time) (*DeviceCodeRecord, error)
	// Durable OAuth/OIDC runtime state.
	PutOAuthClient(ctx context.Context, rec OAuthClientRecord, maxClients int) error
	GetOAuthClient(ctx context.Context, clientID string, now time.Time) (*OAuthClientRecord, error)
	PutOAuthCode(ctx context.Context, rec OAuthCodeRecord) error
	GetOAuthCode(ctx context.Context, codeHash string, now time.Time) (*OAuthCodeRecord, error)
	ConsumeOAuthCode(ctx context.Context, codeHash, clientID, redirectURI string, now time.Time) (*OAuthCodeRecord, error)
	PutOAuthConsent(ctx context.Context, rec OAuthConsentRecord) error
	ConsumeOAuthConsent(ctx context.Context, tokenHash, accountID string, now time.Time) (*OAuthConsentRecord, error)
	PutOIDCState(ctx context.Context, rec OIDCStateRecord) error
	ConsumeOIDCState(ctx context.Context, stateHash string, now time.Time) (*OIDCStateRecord, error)
	// OAuth refresh tokens (rotation lineage + single-use marking) and RFC 7009 revocations.
	PutOAuthRefreshToken(ctx context.Context, rec OAuthRefreshTokenRecord) error
	GetOAuthRefreshToken(ctx context.Context, tokenHash string) (*OAuthRefreshTokenRecord, error)
	ConsumeOAuthRefreshToken(ctx context.Context, tokenHash, clientID string, now time.Time) (*OAuthRefreshTokenRecord, error)
	RevokeOAuthRefreshFamily(ctx context.Context, familyID string, now time.Time) error
	RevokeOAuthAccessToken(ctx context.Context, tokenID string, expiresAt time.Time) error
	IsOAuthAccessTokenRevoked(ctx context.Context, tokenID string, now time.Time) (bool, error)
	PurgeExpiredAuthState(ctx context.Context, now time.Time) error
}

type AuditStore interface {
	// SignBundle and VerifyBundle authenticate portable snapshots with a
	// domain-separated HMAC derived from the store audit HMAC key.
	SignBundle(ctx context.Context, payload []byte) (string, error)
	VerifyBundle(ctx context.Context, payload []byte, signature string) error
	AppendAudit(ctx context.Context, ev audit.Event) (audit.Event, error)
	ListAuditEvents(ctx context.Context, limit int) ([]audit.Event, error)
	// ListAuditEventsBefore returns up to limit events with seq < beforeSeq,
	// newest first. beforeSeq <= 0 starts from the newest event.
	ListAuditEventsBefore(ctx context.Context, beforeSeq int64, limit int) ([]audit.Event, error)
	ListResourceAudit(ctx context.Context, kind, resourceID, action string, limit int) ([]audit.Event, error)
	GetAuditEvent(ctx context.Context, seq int64) (*audit.Event, error)
	VerifyAuditChain(ctx context.Context) error
	// VerifyAuditChainFast verifies from the latest trusted checkpoint.
	VerifyAuditChainFast(ctx context.Context) error
}

type Store interface {
	LifecycleStore
	CatalogStore
	GovernanceStore
	ConsumerStore
	IAMStore
	SCIMStore
	WebhookStore
	InvocationStore
	AuthStateStore
	AuditStore
	WorkbenchStore
}
