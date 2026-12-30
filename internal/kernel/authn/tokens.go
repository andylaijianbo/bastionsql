package authn

import (
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
)

// Bearer token prefixes. The prefix tells a surface which store to resolve a
// token against before any lookup, and it is part of the published format.
const (
	AuthorTokenPrefix       = "bsql_a_"
	ConsumerTokenPrefix     = "bsql_c_"
	OAuthTokenPrefix        = "bsql_o_"
	OAuthRefreshTokenPrefix = "bsql_r_"
	OAuthClientIDPrefix     = "bsql_client_"
	OAuthClientSecretPrefix = "bsql_secret_"
)

// displayPrefixLen is how much of a raw token is stored in clear so people
// can recognise a credential in lists without the secret.
const displayPrefixLen = 12

// Token is a newly minted credential. Raw is shown to the caller once; only
// Prefix and Hash are stored.
type Token struct {
	Raw, Prefix, Hash string
}

// NewAuthorToken mints a personal author token.
func NewAuthorToken() Token { return mint(AuthorTokenPrefix) }

// NewConsumerToken mints a consumer API key.
func NewConsumerToken() Token { return mint(ConsumerTokenPrefix) }

func mint(prefix string) Token { return KnownToken(ids.New(prefix, 20)) }

// KnownToken derives the stored fields of a fixed raw token, such as the demo
// seed credentials, exactly as minting would.
func KnownToken(raw string) Token {
	return Token{Raw: raw, Prefix: raw[:min(displayPrefixLen, len(raw))], Hash: HashToken(raw)}
}

// HashToken is the stored lookup key for a raw bearer token.
func HashToken(raw string) string { return hash.SHA256Hex([]byte(raw)) }

// IsAuthorToken and IsConsumerToken classify a raw bearer token by prefix.
func IsAuthorToken(raw string) bool   { return strings.HasPrefix(raw, AuthorTokenPrefix) }
func IsConsumerToken(raw string) bool { return strings.HasPrefix(raw, ConsumerTokenPrefix) }
func IsOAuthToken(raw string) bool    { return strings.HasPrefix(raw, OAuthTokenPrefix) }
func IsOAuthRefreshToken(raw string) bool {
	return strings.HasPrefix(raw, OAuthRefreshTokenPrefix)
}
