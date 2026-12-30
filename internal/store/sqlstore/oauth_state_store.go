package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// PutOAuthClient sweeps expired clients, evicts the oldest created_at rows if
// at capacity, and stores the client record. SecretHash must already be hashed.
func (s *Store) PutOAuthClient(ctx context.Context, rec store.OAuthClientRecord, maxClients int) error {
	if rec.ClientID == "" || rec.AuthMethod == "" {
		return berr.New(berr.CodeValidationFailed, "oauth client id and auth method are required")
	}
	redirectsJSON, err := marshalSlice(rec.RedirectURIs)
	if err != nil {
		return err
	}
	createdAt := rec.CreatedAt.UTC()
	if createdAt.IsZero() {
		createdAt = time.Now().UTC()
	}
	expiresAt := rec.ExpiresAt.UTC()
	if expiresAt.IsZero() {
		expiresAt = createdAt.Add(24 * time.Hour)
	}
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, s.q(`DELETE FROM oauth_clients WHERE expires_at <= ?`), s.timeArg(createdAt)); err != nil {
		return err
	}
	if maxClients > 0 {
		var count int
		if err := tx.QueryRowContext(ctx, s.q(`SELECT COUNT(*) FROM oauth_clients WHERE client_id <> ?`), rec.ClientID).Scan(&count); err != nil {
			return err
		}
		if toEvict := count - maxClients + 1; toEvict > 0 {
			if _, err := tx.ExecContext(ctx, s.q(`
				DELETE FROM oauth_clients WHERE client_id IN (
					SELECT client_id FROM oauth_clients
					WHERE client_id <> ?
					ORDER BY created_at ASC, client_id ASC
					LIMIT ?
				)`), rec.ClientID, toEvict); err != nil {
				return err
			}
		}
	}
	if _, err := tx.ExecContext(ctx, s.q(`
		INSERT INTO oauth_clients (client_id, secret_hash, auth_method, name, redirect_uris_json, created_at, expires_at)
		VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?)
		ON CONFLICT(client_id) DO UPDATE SET
			secret_hash = excluded.secret_hash,
			auth_method = excluded.auth_method,
			name = excluded.name,
			redirect_uris_json = excluded.redirect_uris_json,
			created_at = excluded.created_at,
			expires_at = excluded.expires_at`),
		rec.ClientID, rec.SecretHash, rec.AuthMethod, rec.Name, redirectsJSON,
		s.timeArg(createdAt), s.timeArg(expiresAt)); err != nil {
		return err
	}
	return tx.Commit()
}

// GetOAuthClient loads an unexpired OAuth client record, removing it if stale.
func (s *Store) GetOAuthClient(ctx context.Context, clientID string, now time.Time) (*store.OAuthClientRecord, error) {
	if clientID == "" {
		return nil, nil
	}
	now = now.UTC()
	var rec store.OAuthClientRecord
	var redirectsStr string
	var cAt, eAt flexTime
	err := s.db.QueryRowContext(ctx, s.q(`
		SELECT client_id, secret_hash, auth_method, name, `+s.textCast("redirect_uris_json")+`, created_at, expires_at
		FROM oauth_clients WHERE client_id = ?`), clientID).
		Scan(&rec.ClientID, &rec.SecretHash, &rec.AuthMethod, &rec.Name, &redirectsStr, &cAt, &eAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !eAt.Valid || !eAt.T.After(now) {
		_, _ = s.db.ExecContext(ctx, s.q(`DELETE FROM oauth_clients WHERE client_id = ? AND expires_at <= ?`), clientID, s.timeArg(now))
		return nil, nil
	}
	_ = json.Unmarshal([]byte(redirectsStr), &rec.RedirectURIs)
	rec.CreatedAt, rec.ExpiresAt = cAt.T, eAt.T
	return &rec, nil
}

// PutOAuthCode persists a hashed, single-use OAuth authorization code.
func (s *Store) PutOAuthCode(ctx context.Context, rec store.OAuthCodeRecord) error {
	if rec.CodeHash == "" || rec.ClientID == "" || rec.ConsumerID == "" {
		return berr.New(berr.CodeValidationFailed, "oauth code hash, client id, and consumer id are required")
	}
	scopesJSON, err := marshalSlice(rec.Scopes)
	if err != nil {
		return err
	}
	createdAt := rec.CreatedAt.UTC()
	if createdAt.IsZero() {
		createdAt = time.Now().UTC()
	}
	_, _ = s.db.ExecContext(ctx, s.q(`DELETE FROM oauth_codes WHERE expires_at <= ?`), s.timeArg(createdAt))
	_, err = s.db.ExecContext(ctx, s.q(`
		INSERT INTO oauth_codes (code_hash, client_id, consumer_id, account_id, redirect_uri, code_challenge, scopes_json, resource, created_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?)`),
		rec.CodeHash, rec.ClientID, rec.ConsumerID, rec.AccountID, rec.RedirectURI,
		rec.Challenge, scopesJSON, rec.Resource, s.timeArg(createdAt), s.timeArg(rec.ExpiresAt.UTC()))
	return err
}

// GetOAuthCode reads an unexpired authorization code without consuming it so
// the token endpoint can verify client, redirect_uri, PKCE and resource first.
func (s *Store) GetOAuthCode(ctx context.Context, codeHash string, now time.Time) (*store.OAuthCodeRecord, error) {
	if codeHash == "" {
		return nil, nil
	}
	now = now.UTC()
	rec, err := s.scanOAuthCode(s.db.QueryRowContext(ctx, s.q(`
		SELECT code_hash, client_id, consumer_id, account_id, redirect_uri, code_challenge, `+s.textCast("scopes_json")+`, resource, created_at, expires_at
		FROM oauth_codes WHERE code_hash = ? AND expires_at > ?`), codeHash, s.timeArg(now)))
	if errors.Is(err, sql.ErrNoRows) {
		_, _ = s.db.ExecContext(ctx, s.q(`DELETE FROM oauth_codes WHERE code_hash = ? AND expires_at <= ?`), codeHash, s.timeArg(now))
		return nil, nil
	}
	return rec, err
}

// ConsumeOAuthCode atomically deletes and returns an unexpired authorization code
// bound to client_id and redirect_uri. Mismatched binding never burns the code.
func (s *Store) ConsumeOAuthCode(ctx context.Context, codeHash, clientID, redirectURI string, now time.Time) (*store.OAuthCodeRecord, error) {
	if codeHash == "" {
		return nil, nil
	}
	now = now.UTC()
	rec, err := s.scanOAuthCode(s.db.QueryRowContext(ctx, s.q(`
		DELETE FROM oauth_codes
		WHERE code_hash = ? AND client_id = ? AND redirect_uri = ? AND expires_at > ?
		RETURNING code_hash, client_id, consumer_id, account_id, redirect_uri, code_challenge, `+s.textCast("scopes_json")+`, resource, created_at, expires_at`),
		codeHash, clientID, redirectURI, s.timeArg(now)))
	if errors.Is(err, sql.ErrNoRows) {
		_, _ = s.db.ExecContext(ctx, s.q(`DELETE FROM oauth_codes WHERE code_hash = ? AND expires_at <= ?`), codeHash, s.timeArg(now))
		return nil, nil
	}
	return rec, err
}

func (s *Store) scanOAuthCode(row *sql.Row) (*store.OAuthCodeRecord, error) {
	var rec store.OAuthCodeRecord
	var scopesStr string
	var cAt, eAt flexTime
	err := row.
		Scan(&rec.CodeHash, &rec.ClientID, &rec.ConsumerID, &rec.AccountID, &rec.RedirectURI, &rec.Challenge, &scopesStr, &rec.Resource, &cAt, &eAt)
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(scopesStr), &rec.Scopes)
	rec.CreatedAt, rec.ExpiresAt = cAt.T, eAt.T
	return &rec, nil
}

// PutOAuthConsent persists a hashed, single-use OAuth consent prompt.
func (s *Store) PutOAuthConsent(ctx context.Context, rec store.OAuthConsentRecord) error {
	if rec.TokenHash == "" || rec.AccountID == "" || rec.ClientID == "" {
		return berr.New(berr.CodeValidationFailed, "oauth consent token hash, account id, and client id are required")
	}
	scopesJSON, err := marshalSlice(rec.Scopes)
	if err != nil {
		return err
	}
	createdAt := rec.CreatedAt.UTC()
	if createdAt.IsZero() {
		createdAt = time.Now().UTC()
	}
	_, _ = s.db.ExecContext(ctx, s.q(`DELETE FROM oauth_consents WHERE expires_at <= ?`), s.timeArg(createdAt))
	_, err = s.db.ExecContext(ctx, s.q(`
		INSERT INTO oauth_consents (token_hash, account_id, client_id, client_name, consumer_id, redirect_uri, code_challenge, scopes_json, resource, state, created_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?)`),
		rec.TokenHash, rec.AccountID, rec.ClientID, rec.ClientName, rec.ConsumerID,
		rec.RedirectURI, rec.Challenge, scopesJSON, rec.Resource, rec.State,
		s.timeArg(createdAt), s.timeArg(rec.ExpiresAt.UTC()))
	return err
}

// ConsumeOAuthConsent atomically deletes and returns an unexpired consent row
// only when account_id matches. Wrong-account callers receive
// store.ErrConsentAccountMismatch without burning the consent token.
func (s *Store) ConsumeOAuthConsent(ctx context.Context, tokenHash, accountID string, now time.Time) (*store.OAuthConsentRecord, error) {
	if tokenHash == "" {
		return nil, nil
	}
	now = now.UTC()
	var rec store.OAuthConsentRecord
	var scopesStr string
	var cAt, eAt flexTime
	err := s.db.QueryRowContext(ctx, s.q(`
		DELETE FROM oauth_consents
		WHERE token_hash = ? AND account_id = ? AND expires_at > ?
		RETURNING token_hash, account_id, client_id, client_name, consumer_id, redirect_uri, code_challenge, `+s.textCast("scopes_json")+`, resource, state, created_at, expires_at`),
		tokenHash, accountID, s.timeArg(now)).
		Scan(&rec.TokenHash, &rec.AccountID, &rec.ClientID, &rec.ClientName, &rec.ConsumerID, &rec.RedirectURI, &rec.Challenge, &scopesStr, &rec.Resource, &rec.State, &cAt, &eAt)
	if errors.Is(err, sql.ErrNoRows) {
		var ownerID string
		var exp flexTime
		checkErr := s.db.QueryRowContext(ctx, s.q(`SELECT account_id, expires_at FROM oauth_consents WHERE token_hash = ?`), tokenHash).Scan(&ownerID, &exp)
		if errors.Is(checkErr, sql.ErrNoRows) {
			return nil, nil
		}
		if checkErr != nil {
			return nil, checkErr
		}
		if !exp.Valid || !exp.T.After(now) {
			_, _ = s.db.ExecContext(ctx, s.q(`DELETE FROM oauth_consents WHERE token_hash = ? AND expires_at <= ?`), tokenHash, s.timeArg(now))
			return nil, nil
		}
		if ownerID != accountID {
			return nil, store.ErrConsentAccountMismatch
		}
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(scopesStr), &rec.Scopes)
	rec.CreatedAt, rec.ExpiresAt = cAt.T, eAt.T
	return &rec, nil
}

// PutOIDCState persists a hashed, single-use browser OIDC state record.
func (s *Store) PutOIDCState(ctx context.Context, rec store.OIDCStateRecord) error {
	if rec.StateHash == "" {
		return berr.New(berr.CodeValidationFailed, "oidc state hash is required")
	}
	createdAt := rec.CreatedAt.UTC()
	if createdAt.IsZero() {
		createdAt = time.Now().UTC()
	}
	_, _ = s.db.ExecContext(ctx, s.q(`DELETE FROM oidc_states WHERE expires_at <= ?`), s.timeArg(createdAt))
	_, err := s.db.ExecContext(ctx, s.q(`
		INSERT INTO oidc_states (state_hash, nonce, verifier, redirect_uri, created_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?)`),
		rec.StateHash, rec.Nonce, rec.Verifier, rec.RedirectURI,
		s.timeArg(createdAt), s.timeArg(rec.ExpiresAt.UTC()))
	return err
}

// ConsumeOIDCState atomically deletes and returns an unexpired OIDC state record.
func (s *Store) ConsumeOIDCState(ctx context.Context, stateHash string, now time.Time) (*store.OIDCStateRecord, error) {
	if stateHash == "" {
		return nil, nil
	}
	now = now.UTC()
	var rec store.OIDCStateRecord
	var cAt, eAt flexTime
	err := s.db.QueryRowContext(ctx, s.q(`
		DELETE FROM oidc_states
		WHERE state_hash = ? AND expires_at > ?
		RETURNING state_hash, nonce, verifier, redirect_uri, created_at, expires_at`),
		stateHash, s.timeArg(now)).
		Scan(&rec.StateHash, &rec.Nonce, &rec.Verifier, &rec.RedirectURI, &cAt, &eAt)
	if errors.Is(err, sql.ErrNoRows) {
		_, _ = s.db.ExecContext(ctx, s.q(`DELETE FROM oidc_states WHERE state_hash = ? AND expires_at <= ?`), stateHash, s.timeArg(now))
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	rec.CreatedAt, rec.ExpiresAt = cAt.T, eAt.T
	return &rec, nil
}

// PutOAuthRefreshToken stores a hashed, unused OAuth refresh token.
func (s *Store) PutOAuthRefreshToken(ctx context.Context, rec store.OAuthRefreshTokenRecord) error {
	if rec.TokenHash == "" || rec.FamilyID == "" || rec.ClientID == "" || rec.ConsumerID == "" || rec.ExpiresAt.IsZero() {
		return berr.New(berr.CodeValidationFailed, "oauth refresh token hash, family id, client id, consumer id, and expiry are required")
	}
	scopesJSON, err := marshalSlice(rec.Scopes)
	if err != nil {
		return err
	}
	createdAt := rec.CreatedAt.UTC()
	if createdAt.IsZero() {
		createdAt = time.Now().UTC()
	}
	_, err = s.db.ExecContext(ctx, s.q(`
		INSERT INTO oauth_refresh_tokens (token_hash, family_id, client_id, consumer_id, account_id, resource, scopes_json, created_at, expires_at, used_at, revoked_at)
		VALUES (?, ?, ?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, NULL, NULL)`),
		rec.TokenHash, rec.FamilyID, rec.ClientID, rec.ConsumerID, rec.AccountID, rec.Resource,
		scopesJSON, s.timeArg(createdAt), s.timeArg(rec.ExpiresAt.UTC()))
	return err
}

// GetOAuthRefreshToken loads a refresh token record by hash regardless of use
// or revocation state so replay and reuse checks can distinguish them.
func (s *Store) GetOAuthRefreshToken(ctx context.Context, tokenHash string) (*store.OAuthRefreshTokenRecord, error) {
	if tokenHash == "" {
		return nil, nil
	}
	rec, err := s.scanOAuthRefreshToken(s.db.QueryRowContext(ctx, s.q(`
		SELECT token_hash, family_id, client_id, consumer_id, account_id, resource, `+s.textCast("scopes_json")+`, created_at, expires_at, used_at, revoked_at
		FROM oauth_refresh_tokens WHERE token_hash = ?`), tokenHash))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return rec, err
}

// ConsumeOAuthRefreshToken atomically marks an unexpired, unused, unrevoked
// refresh token as used by its owning client, keeping the row for replay checks.
// Wrong-client or already-used tokens are not modified.
func (s *Store) ConsumeOAuthRefreshToken(ctx context.Context, tokenHash, clientID string, now time.Time) (*store.OAuthRefreshTokenRecord, error) {
	if tokenHash == "" || clientID == "" {
		return nil, nil
	}
	now = now.UTC()
	rec, err := s.scanOAuthRefreshToken(s.db.QueryRowContext(ctx, s.q(`
		UPDATE oauth_refresh_tokens SET used_at = ?
		WHERE token_hash = ? AND client_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
		RETURNING token_hash, family_id, client_id, consumer_id, account_id, resource, `+s.textCast("scopes_json")+`, created_at, expires_at, used_at, revoked_at`),
		s.timeArg(now), tokenHash, clientID, s.timeArg(now)))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return rec, err
}

// RevokeOAuthRefreshFamily revokes all not-yet-revoked refresh tokens sharing a family.
func (s *Store) RevokeOAuthRefreshFamily(ctx context.Context, familyID string, now time.Time) error {
	if familyID == "" {
		return berr.New(berr.CodeValidationFailed, "oauth refresh token family id is required")
	}
	_, err := s.db.ExecContext(ctx, s.q(`UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL`), s.timeArg(now.UTC()), familyID)
	return err
}

// RevokeOAuthAccessToken denylists a signed OAuth access token by jti until its exp.
func (s *Store) RevokeOAuthAccessToken(ctx context.Context, tokenID string, expiresAt time.Time) error {
	if tokenID == "" {
		return berr.New(berr.CodeValidationFailed, "oauth access token id is required")
	}
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO revoked_oauth_access_tokens (token_id, expires_at) VALUES (?, ?) ON CONFLICT (token_id) DO NOTHING`),
		tokenID, s.timeArg(expiresAt.UTC()))
	return err
}

// IsOAuthAccessTokenRevoked reports whether tokenID is denylisted at now.
func (s *Store) IsOAuthAccessTokenRevoked(ctx context.Context, tokenID string, now time.Time) (bool, error) {
	if tokenID == "" {
		return false, nil
	}
	var count int
	err := s.db.QueryRowContext(ctx, s.q(`SELECT COUNT(*) FROM revoked_oauth_access_tokens WHERE token_id = ? AND expires_at > ?`), tokenID, s.timeArg(now.UTC())).Scan(&count)
	if err != nil {
		return false, err
	}
	return count > 0, nil
}

func (s *Store) scanOAuthRefreshToken(row *sql.Row) (*store.OAuthRefreshTokenRecord, error) {
	var rec store.OAuthRefreshTokenRecord
	var scopesStr string
	var cAt, eAt, uAt, rAt flexTime
	err := row.Scan(&rec.TokenHash, &rec.FamilyID, &rec.ClientID, &rec.ConsumerID, &rec.AccountID, &rec.Resource, &scopesStr, &cAt, &eAt, &uAt, &rAt)
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(scopesStr), &rec.Scopes)
	rec.CreatedAt, rec.ExpiresAt = cAt.T, eAt.T
	rec.UsedAt, rec.RevokedAt = uAt.Ptr(), rAt.Ptr()
	return &rec, nil
}

// PurgeExpiredAuthState removes expired session, device-code, and OAuth/OIDC runtime state rows.
func (s *Store) PurgeExpiredAuthState(ctx context.Context, now time.Time) error {
	nowArg := s.timeArg(now.UTC())
	for _, tbl := range []string{"sessions", "device_codes", "oauth_clients", "oauth_codes", "oauth_consents", "oidc_states", "oauth_refresh_tokens", "revoked_oauth_access_tokens"} {
		if _, err := s.db.ExecContext(ctx, s.q(`DELETE FROM `+tbl+` WHERE expires_at <= ?`), nowArg); err != nil {
			return err
		}
	}
	return nil
}

// RevokeAccountAccess revokes an account across all three token planes in a
// single audit transaction: deletes active sessions, revokes active author
// tokens, and advances accounts.tokens_revoked_before so actor-bound OAuth
// tokens issued at or before `at` are immediately rejected.
func (s *Store) RevokeAccountAccess(ctx context.Context, accountID, actorID string, at time.Time) error {
	if accountID == "" {
		return berr.New(berr.CodeValidationFailed, "account id is required")
	}
	if at.IsZero() {
		at = time.Now().UTC()
	} else {
		at = at.UTC()
	}
	atArg := s.timeArg(at)
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.ExecContext(ctx, s.q(`UPDATE accounts SET tokens_revoked_before = ?, updated_at = ? WHERE id = ?`), atArg, atArg, accountID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return store.ErrNotFound
	}
	sessRes, err := tx.ExecContext(ctx, s.q(`DELETE FROM sessions WHERE account_id = ?`), accountID)
	if err != nil {
		return err
	}
	sessionsRevoked, _ := sessRes.RowsAffected()

	tokRes, err := tx.ExecContext(ctx, s.q(`UPDATE author_tokens SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL`), atArg, accountID)
	if err != nil {
		return err
	}
	authorTokensRevoked, _ := tokRes.RowsAffected()

	if err := tx.queueAuditChange(actorID, "account.access_revoked", "account", accountID, "Revoked account sessions and tokens", map[string]any{
		"sessionsRevoked":     sessionsRevoked,
		"authorTokensRevoked": authorTokensRevoked,
		"tokensRevokedBefore": at.Format(time.RFC3339Nano),
	}); err != nil {
		return err
	}
	if err := tx.commit(ctx); err != nil {
		return err
	}
	s.bump(ctx, "account.access_revoked", "", "", accountID)
	return nil
}
