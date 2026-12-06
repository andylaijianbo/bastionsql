package datasource

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"fmt"
	"strings"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/store"
)

// BuildTLSConfig constructs a strict TLS >= 1.2 configuration for PostgreSQL/MySQL datasources,
// supporting custom CA certificates, mTLS client certs, SNI override, and explicit fail-closed PEM parsing.
func BuildTLSConfig(host string, ssl *store.DatasourceSSL) (*tls.Config, string, error) {
	if ssl == nil || !ssl.Enabled {
		return nil, "", nil
	}

	insecureSkipVerify := ssl.RejectUnauthorized != nil && !*ssl.RejectUnauthorized
	serverName := strings.TrimSpace(ssl.ServerName)
	if serverName == "" {
		serverName = strings.TrimSpace(host)
	}

	cfg := &tls.Config{
		MinVersion:         tls.VersionTLS12,
		ServerName:         serverName,
		InsecureSkipVerify: insecureSkipVerify,
	}

	if caPEM := strings.TrimSpace(ssl.CA); caPEM != "" {
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM([]byte(caPEM)) {
			return nil, "", berr.New(berr.CodeValidationFailed, "Invalid datasource SSL CA certificate PEM")
		}
		cfg.RootCAs = pool
	}

	certPEM := strings.TrimSpace(ssl.Cert)
	keyPEM := strings.TrimSpace(ssl.Key)
	if (certPEM != "") != (keyPEM != "") {
		return nil, "", berr.New(berr.CodeValidationFailed, "Both SSL client cert and key PEM are required for mTLS")
	}
	if certPEM != "" && keyPEM != "" {
		kp, err := tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
		if err != nil {
			return nil, "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid mTLS client keypair: %v", err))
		}
		cfg.Certificates = []tls.Certificate{kp}
	}

	sum := sha256.Sum256([]byte(fmt.Sprintf("%s|%v|%s|%s|%s",
		serverName, insecureSkipVerify, ssl.CA, ssl.Cert, ssl.Key)))
	key := "bastion_tls_" + hex.EncodeToString(sum[:8])
	return cfg, key, nil
}
