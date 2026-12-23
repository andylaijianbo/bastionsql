package store

import "strings"

// Candidate lifecycle states, persisted in candidates.state.
const (
	CandidateProposed  = "PROPOSED"
	CandidateApproved  = "APPROVED"
	CandidateRejected  = "REJECTED"
	CandidateActivated = "ACTIVATED"
)

// Review decisions, persisted in approvals.decision. The migrations constrain
// the column to exactly these values.
const (
	DecisionApproved         = "Approved"
	DecisionChangesRequested = "ChangesRequested"
)

// Access request states, persisted in access_requests.state. They share
// spellings with candidate states but belong to a separate lifecycle.
const (
	AccessRequestPending  = "PENDING"
	AccessRequestApproved = "APPROVED"
	AccessRequestRejected = "REJECTED"
)

// Webhook outbox lifecycle states, persisted in webhook_outbox.status.
const (
	OutboxPending   = "pending"
	OutboxDelivered = "delivered"
	OutboxFailed    = "failed"
)

// Principal status, persisted in accounts.status and consumers.status.
const (
	StatusActive   = "active"
	StatusDisabled = "disabled"
)

// Principal kinds. Accounts are human or service; consumers are agent or
// service. Human-only permissions (approvals, access requests) require
// KindHuman.
const (
	KindHuman   = "human"
	KindService = "service"
	KindAgent   = "agent"
)

// IsActive reports whether the account exists and is enabled.
func (a *AccountRecord) IsActive() bool {
	return a != nil && strings.EqualFold(a.Status, StatusActive)
}

// IsActiveHuman reports whether the account is an enabled human, the only
// principal that may hold human-only permissions or sign in interactively.
func (a *AccountRecord) IsActiveHuman() bool {
	return a.IsActive() && strings.EqualFold(a.Kind, KindHuman)
}

// IsActive reports whether the consumer exists and is enabled.
func (c *ConsumerRecord) IsActive() bool {
	return c != nil && strings.EqualFold(c.Status, StatusActive)
}
