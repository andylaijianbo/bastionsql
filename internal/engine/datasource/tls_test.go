package datasource

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"testing"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func generateTestPKI(t *testing.T) (caPEM, srvCertPEM, srvKeyPEM, cliCertPEM, cliKeyPEM string) {
	t.Helper()

	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "BastionSQL Test CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	caCert, _ := x509.ParseCertificate(caDER)
	caPEM = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}))

	signLeaf := func(cn string, ip net.IP, extUsage x509.ExtKeyUsage) (string, string) {
		k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		tmpl := &x509.Certificate{
			SerialNumber: big.NewInt(time.Now().UnixNano()),
			Subject:      pkix.Name{CommonName: cn},
			NotBefore:    time.Now().Add(-time.Hour),
			NotAfter:     time.Now().Add(time.Hour),
			KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
			ExtKeyUsage:  []x509.ExtKeyUsage{extUsage},
		}
		if ip != nil {
			tmpl.IPAddresses = []net.IP{ip}
			tmpl.DNSNames = []string{"localhost"}
		}
		der, err := x509.CreateCertificate(rand.Reader, tmpl, caCert, &k.PublicKey, caKey)
		if err != nil {
			t.Fatal(err)
		}
		kBytes, _ := x509.MarshalECPrivateKey(k)
		cPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
		kPEM := string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kBytes}))
		return cPEM, kPEM
	}

	srvCertPEM, srvKeyPEM = signLeaf("127.0.0.1", net.ParseIP("127.0.0.1"), x509.ExtKeyUsageServerAuth)
	cliCertPEM, cliKeyPEM = signLeaf("bastionsql-client", nil, x509.ExtKeyUsageClientAuth)
	return
}

func TestBuildTLSConfigAndMTLSHandshake(t *testing.T) {
	caPEM, srvCertPEM, srvKeyPEM, cliCertPEM, cliKeyPEM := generateTestPKI(t)

	// 1. Invalid PEM must fail closed with BASTION_VALIDATION_FAILED
	if _, _, err := BuildTLSConfig("127.0.0.1", &store.DatasourceSSL{Enabled: true, CA: "NOT-A-PEM"}); err == nil {
		t.Fatal("expected invalid CA PEM to fail closed")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeValidationFailed {
		t.Fatalf("expected CodeValidationFailed, got: %v", err)
	}

	// Mismatched cert without key must fail closed
	if _, _, err := BuildTLSConfig("127.0.0.1", &store.DatasourceSSL{Enabled: true, CA: caPEM, Cert: cliCertPEM}); err == nil {
		t.Fatal("expected partial mTLS keypair to fail closed")
	}

	// 2. Start mTLS TLS listener requiring verified client cert
	srvKP, err := tls.X509KeyPair([]byte(srvCertPEM), []byte(srvKeyPEM))
	if err != nil {
		t.Fatal(err)
	}
	caPool := x509.NewCertPool()
	caPool.AppendCertsFromPEM([]byte(caPEM))

	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{srvKP},
		ClientAuth:   tls.RequireAndVerifyClientCert,
		ClientCAs:    caPool,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.(*tls.Conn).Handshake()
			_ = c.Close()
		}
	}()

	addr := ln.Addr().String()

	// Without CA or client cert -> handshake MUST fail
	if conn, err := tls.Dial("tcp", addr, &tls.Config{MinVersion: tls.VersionTLS12}); err == nil {
		_ = conn.Close()
		t.Fatal("expected untrusted CA handshake to fail")
	}

	// Custom CA only (missing client cert) -> mTLS server MUST reject
	caOnlyCfg, _, err := BuildTLSConfig("127.0.0.1", &store.DatasourceSSL{Enabled: true, CA: caPEM})
	if err != nil {
		t.Fatal(err)
	}
	if conn, err := tls.Dial("tcp", addr, caOnlyCfg); err == nil {
		_, rErr := conn.Read(make([]byte, 1))
		_ = conn.Close()
		if rErr == nil {
			t.Fatal("expected mTLS server to reject connection missing client cert")
		}
	}

	// Full CA + mTLS client cert -> MUST succeed cleanly
	fullCfg, _, err := BuildTLSConfig("127.0.0.1", &store.DatasourceSSL{
		Enabled: true,
		CA:      caPEM,
		Cert:    cliCertPEM,
		Key:     cliKeyPEM,
	})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := tls.Dial("tcp", addr, fullCfg)
	if err != nil {
		t.Fatalf("expected valid mTLS handshake to succeed, got: %v", err)
	}
	_ = conn.Close()
}
