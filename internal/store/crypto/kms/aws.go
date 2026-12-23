package kms

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"
)

type awsConfig struct {
	Region, Endpoint, KeyID                    string
	AccessKeyID, SecretAccessKey, SessionToken string
	Client                                     *http.Client
}

type awsCredentials struct{ AccessKeyID, SecretAccessKey, SessionToken string }

// decryptAWS calls KMS Decrypt with a SigV4-signed request. Credentials come
// from the environment or, when absent, the EC2 instance role.
func decryptAWS(ctx context.Context, cfg awsConfig, ciphertext string) ([]byte, error) {
	region := strings.TrimSpace(cfg.Region)
	ciphertext = strings.TrimSpace(ciphertext)
	switch {
	case region == "":
		return nil, fmt.Errorf("BASTION_AWS_REGION is required")
	case ciphertext == "":
		return nil, fmt.Errorf("BASTION_AWS_KMS_CIPHERTEXT is required")
	}
	if _, err := base64.StdEncoding.DecodeString(ciphertext); err != nil {
		return nil, fmt.Errorf("BASTION_AWS_KMS_CIPHERTEXT must be base64")
	}
	creds, err := awsResolver(ctx, cfg)
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimSpace(cfg.Endpoint)
	if endpoint == "" {
		endpoint = "https://kms." + region + ".amazonaws.com/"
	}
	payload, err := json.Marshal(map[string]string{"CiphertextBlob": ciphertext})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-amz-json-1.1")
	req.Header.Set("X-Amz-Target", "TrentService.Decrypt")
	signAWSRequest(req, payload, region, "kms", creds, time.Now().UTC())
	client := cfg.Client
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("decrypt request failed: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, fmt.Errorf("read decrypt response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		var out struct {
			Type    string `json:"__type"`
			Message string `json:"message"`
		}
		detail := ""
		if json.Unmarshal(raw, &out) == nil && out.Message != "" {
			msg := out.Message
			if len(msg) > 300 {
				msg = msg[:300]
			}
			detail = ": " + msg
		}
		return nil, fmt.Errorf("decrypt failed with HTTP %d%s", resp.StatusCode, detail)
	}
	var out struct {
		Plaintext string `json:"Plaintext"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("decode decrypt response: %w", err)
	}
	plain, err := base64.StdEncoding.DecodeString(out.Plaintext)
	if err != nil || len(plain) == 0 {
		return nil, fmt.Errorf("decrypt response did not contain a valid plaintext key")
	}
	return plain, nil
}

func awsResolver(ctx context.Context, cfg awsConfig) (awsCredentials, error) {
	if cfg.AccessKeyID != "" || cfg.SecretAccessKey != "" {
		if cfg.AccessKeyID == "" || cfg.SecretAccessKey == "" {
			return awsCredentials{}, fmt.Errorf("BASTION_AWS_ACCESS_KEY_ID and BASTION_AWS_SECRET_ACCESS_KEY must be set together")
		}
		return awsCredentials{AccessKeyID: cfg.AccessKeyID, SecretAccessKey: cfg.SecretAccessKey, SessionToken: cfg.SessionToken}, nil
	}
	if strings.EqualFold(os.Getenv("AWS_EC2_METADATA_DISABLED"), "true") {
		return awsCredentials{}, fmt.Errorf("no AWS credentials configured and instance metadata is disabled")
	}
	return imdsCredentials(ctx, cfg.Client)
}

const imdsBase = "http://169.254.169.254"

func imdsCredentials(ctx context.Context, client *http.Client) (awsCredentials, error) {
	if client == nil {
		client = &http.Client{Timeout: 2 * time.Second}
	}
	tokenReq, err := http.NewRequestWithContext(ctx, http.MethodPut, imdsBase+"/latest/api/token", nil)
	if err != nil {
		return awsCredentials{}, err
	}
	tokenReq.Header.Set("X-aws-ec2-metadata-token-ttl-seconds", "21600")
	tokenResp, err := client.Do(tokenReq)
	if err != nil {
		return awsCredentials{}, fmt.Errorf("instance metadata token unavailable: %w", err)
	}
	token, _ := io.ReadAll(io.LimitReader(tokenResp.Body, 4096))
	_ = tokenResp.Body.Close()
	if tokenResp.StatusCode != http.StatusOK || len(token) == 0 {
		return awsCredentials{}, fmt.Errorf("instance metadata token unavailable (HTTP %d)", tokenResp.StatusCode)
	}
	get := func(path string) ([]byte, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, imdsBase+path, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("X-aws-ec2-metadata-token", string(token))
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("instance metadata HTTP %d", resp.StatusCode)
		}
		return io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	}
	roleRaw, err := get("/latest/meta-data/iam/security-credentials/")
	if err != nil {
		return awsCredentials{}, err
	}
	role := strings.TrimSpace(strings.Split(string(roleRaw), "\n")[0])
	if role == "" {
		return awsCredentials{}, fmt.Errorf("instance has no IAM role")
	}
	credsRaw, err := get("/latest/meta-data/iam/security-credentials/" + role)
	if err != nil {
		return awsCredentials{}, err
	}
	var out struct {
		AccessKeyID     string `json:"AccessKeyId"`
		SecretAccessKey string `json:"SecretAccessKey"`
		Token           string `json:"Token"`
	}
	if err := json.Unmarshal(credsRaw, &out); err != nil || out.AccessKeyID == "" {
		return awsCredentials{}, fmt.Errorf("instance role credentials are unavailable")
	}
	return awsCredentials{AccessKeyID: out.AccessKeyID, SecretAccessKey: out.SecretAccessKey, SessionToken: out.Token}, nil
}

func signAWSRequest(req *http.Request, payload []byte, region, service string, creds awsCredentials, now time.Time) {
	amzDate := now.Format("20060102T150405Z")
	date := now.Format("20060102")
	req.Header.Set("X-Amz-Date", amzDate)
	if creds.SessionToken != "" {
		req.Header.Set("X-Amz-Security-Token", creds.SessionToken)
	}
	headers := map[string]string{
		"content-type": strings.TrimSpace(req.Header.Get("Content-Type")),
		"host":         req.URL.Host,
		"x-amz-date":   amzDate,
		"x-amz-target": strings.TrimSpace(req.Header.Get("X-Amz-Target")),
	}
	if creds.SessionToken != "" {
		headers["x-amz-security-token"] = creds.SessionToken
	}
	names := make([]string, 0, len(headers))
	for name := range headers {
		names = append(names, name)
	}
	sort.Strings(names)
	var canonicalHeaders strings.Builder
	for _, name := range names {
		canonicalHeaders.WriteString(name)
		canonicalHeaders.WriteByte(':')
		canonicalHeaders.WriteString(headers[name])
		canonicalHeaders.WriteByte('\n')
	}
	signedHeaders := strings.Join(names, ";")
	uri := req.URL.EscapedPath()
	if uri == "" {
		uri = "/"
	}
	bodyHash := sha256Hex(payload)
	canonical := strings.Join([]string{
		req.Method, uri, req.URL.Query().Encode(), canonicalHeaders.String(), signedHeaders, bodyHash,
	}, "\n")
	scope := date + "/" + region + "/" + service + "/aws4_request"
	stringToSign := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256Hex([]byte(canonical))
	key := hmacSHA256([]byte("AWS4"+creds.SecretAccessKey), date)
	key = hmacSHA256(key, region)
	key = hmacSHA256(key, service)
	key = hmacSHA256(key, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(key, stringToSign))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+creds.AccessKeyID+"/"+scope+
		", SignedHeaders="+signedHeaders+", Signature="+signature)
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256(key []byte, data string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(data))
	return mac.Sum(nil)
}
