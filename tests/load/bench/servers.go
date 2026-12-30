package main

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const (
	benchMasterKey = "bastionsql-benchmark-master-key-not-a-secret"
	adminUser      = "admin"
	adminPassword  = "bench-admin-password-123"
)

type replica struct {
	name, role, addr string
	cmd              *exec.Cmd
	log              string
	exited           chan struct{}
}

func (r *replica) url() string { return "http://" + r.addr }

func freeAddr() (string, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	defer ln.Close()
	return ln.Addr().String(), nil
}

// startReplica launches one bastionsql server process against the shared
// PostgreSQL metadata schema. Settings travel in the environment the way a
// real deployment passes them; the parent's own BASTION_* variables are dropped
// so the run is hermetic.
func startReplica(ctx context.Context, o options, dir, schema, name, role string) (*replica, error) {
	addr, err := freeAddr()
	if err != nil {
		return nil, err
	}
	r := &replica{name: name, role: role, addr: addr, log: filepath.Join(dir, name+".log"), exited: make(chan struct{})}
	logf, err := os.Create(r.log)
	if err != nil {
		return nil, err
	}
	var env []string
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(strings.ToUpper(kv), "BASTION_") {
			env = append(env, kv)
		}
	}
	env = append(env,
		"BASTION_STORE_DIALECT=postgresql",
		"BASTION_PG_URL="+o.pgDSN,
		"BASTION_PG_SCHEMA="+schema,
		"BASTION_ROLE="+role,
		"BASTION_LISTEN_ADDR="+addr,
		"BASTION_MASTER_KEY="+benchMasterKey,
		"BASTION_ALLOW_PRIVATE_IP=true",
		"BASTION_ALLOW_SELF_APPROVAL=true",
		"BASTION_BOOTSTRAP_ADMIN_USERNAME="+adminUser,
		"BASTION_BOOTSTRAP_ADMIN_PASSWORD="+adminPassword,
	)
	r.cmd = exec.Command(o.bin, "server")
	r.cmd.Dir, r.cmd.Env, r.cmd.Stdout, r.cmd.Stderr = dir, env, logf, logf
	if err := r.cmd.Start(); err != nil {
		_ = logf.Close()
		return nil, fmt.Errorf("start %s: %w", name, err)
	}
	go func() { _ = r.cmd.Wait(); _ = logf.Close(); close(r.exited) }()
	if err := r.waitReady(ctx); err != nil {
		r.stop()
		return nil, fmt.Errorf("%s did not become ready: %w\n--- %s (tail) ---\n%s", name, err, name, tail(r.log, 40))
	}
	return r, nil
}

func (r *replica) waitReady(ctx context.Context) error {
	deadline := time.Now().Add(60 * time.Second)
	client := &http.Client{Timeout: 2 * time.Second}
	for time.Now().Before(deadline) {
		select {
		case <-r.exited:
			return fmt.Errorf("process exited")
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		resp, err := client.Get(r.url() + "/readyz")
		if err == nil {
			ok := resp.StatusCode == http.StatusOK
			_ = resp.Body.Close()
			if ok {
				return nil
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	return fmt.Errorf("timeout waiting for /readyz")
}

func (r *replica) stop() {
	if r.cmd == nil || r.cmd.Process == nil {
		return
	}
	// SIGTERM triggers the graceful shutdown path; Windows has no such signal
	// for child processes, so Signal fails and Kill takes over.
	if err := r.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		_ = r.cmd.Process.Kill()
	}
	select {
	case <-r.exited:
	case <-time.After(15 * time.Second):
		_ = r.cmd.Process.Kill()
		<-r.exited
	}
}

func tail(path string, n int) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "(no log: " + err.Error() + ")"
	}
	lines := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}
