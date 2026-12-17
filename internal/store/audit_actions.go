package store

import (
	"fmt"
	"strings"
)

// Audit actions whose presence MissingGovernanceAudit reconciles against the
// business tables. Writers and the reconciliation query must spell them the
// same way, so both use these constants.
const (
	AuditReleaseActivated    = "release.activated"
	AuditReleaseRolledBack   = "release.rolled_back"
	AuditBindingRevoked      = "binding.revoked"
	AuditGrantReviewed       = "grant.reviewed"
	AuditTokenRevoked        = "account.token_revoked"
	AuditCredentialRevoked   = "consumer.credential_revoked"
	AuditCandidateProposed   = "candidate.proposed"
	auditCandidatePrefix     = "candidate."
	auditAccessRequestPrefix = "access_request."
)

// AuditCandidateReviewed is the action recorded when a review moves a
// candidate to state.
func AuditCandidateReviewed(state string) string {
	return auditCandidatePrefix + strings.ToLower(state)
}

// AuditAccessRequestDecided is the action recorded when an access request is
// decided into state.
func AuditAccessRequestDecided(state string) string {
	return auditAccessRequestPrefix + strings.ToLower(state)
}

// ReleaseRef identifies one release version as "api@env#vN". It is the audit
// resource ID of a release and the value of X-Bastion-Expected-Release.
func ReleaseRef(apiID, env string, releaseNo int) string {
	return fmt.Sprintf("%s@%s#v%d", apiID, env, releaseNo)
}

// RollbackCandidatePrefix marks releases created by a rollback rather than a
// reviewed candidate; RollbackCandidateID builds their candidate ID.
const RollbackCandidatePrefix = "rollback-from-v"

func RollbackCandidateID(targetReleaseNo int) string {
	return fmt.Sprintf("%s%d", RollbackCandidatePrefix, targetReleaseNo)
}
