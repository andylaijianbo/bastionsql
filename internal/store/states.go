package store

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
