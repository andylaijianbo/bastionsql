package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// roundRobin is a tiny reverse proxy standing in for a load balancer. It sits
// in front of every topology (also with one replica) so the proxy cost is the
// same in all cases.
type roundRobin struct {
	targets []*url.URL
	next    atomic.Uint64
	counts  []atomic.Int64
	rp      *httputil.ReverseProxy
}

func newRoundRobin(upstreams []string, conns int) (*roundRobin, error) {
	rr := &roundRobin{counts: make([]atomic.Int64, len(upstreams))}
	for _, u := range upstreams {
		t, err := url.Parse(u)
		if err != nil {
			return nil, err
		}
		rr.targets = append(rr.targets, t)
	}
	rr.rp = &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			i := int(rr.next.Add(1)-1) % len(rr.targets)
			rr.counts[i].Add(1)
			pr.SetURL(rr.targets[i])
		},
		Transport: &http.Transport{MaxIdleConns: conns * 2, MaxIdleConnsPerHost: conns * 2, IdleConnTimeout: 90 * time.Second, DisableCompression: true},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			w.WriteHeader(http.StatusBadGateway)
		},
	}
	return rr, nil
}

func (rr *roundRobin) ServeHTTP(w http.ResponseWriter, r *http.Request) { rr.rp.ServeHTTP(w, r) }

func (rr *roundRobin) snapshot() []int64 {
	out := make([]int64, len(rr.counts))
	for i := range rr.counts {
		out[i] = rr.counts[i].Load()
	}
	return out
}

type channel struct {
	name  string
	build func(base, token string, seq int64) (*http.Request, error)
	valid func(body []byte) bool
}

var (
	rowMarker = []byte(`"order_no"`)
	errMarker = []byte(`"isError":true`)
)

// afterID keeps afterId well inside the seeded id range so each page has
// rows. The API has no response cache, so every request executes on PostgreSQL;
// afterId only varies the scanned range.
func afterID(seq int64, seedRows int) int { return int(seq % int64(seedRows-pageRows*4)) }

func httpChannel(seedRows int) channel {
	return channel{
		name: "HTTP /svc invoke",
		build: func(base, token string, seq int64) (*http.Request, error) {
			u := base + "/svc" + apiPath + "?env=prod&status=paid&afterId=" + strconv.Itoa(afterID(seq, seedRows))
			req, err := http.NewRequest(http.MethodGet, u, nil)
			if err != nil {
				return nil, err
			}
			req.Header.Set("Authorization", "Bearer "+token)
			req.Header.Set("Accept", "application/json")
			return req, nil
		},
		valid: func(b []byte) bool { return bytes.Contains(b, rowMarker) },
	}
}

func mcpChannel(seedRows int) channel {
	return channel{
		name: "MCP /mcp tools/call",
		build: func(base, token string, seq int64) (*http.Request, error) {
			body := `{"jsonrpc":"2.0","id":` + strconv.FormatInt(seq, 10) + `,"method":"tools/call","params":{"name":"bastion_invoke_api","arguments":{"apiId":"` +
				apiID + `","params":{"status":"paid","afterId":` + strconv.Itoa(afterID(seq, seedRows)) + `}}}}`
			req, err := http.NewRequest(http.MethodPost, base+"/mcp?env=prod", bytes.NewReader([]byte(body)))
			if err != nil {
				return nil, err
			}
			req.Header.Set("Authorization", "Bearer "+token)
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Accept", "application/json, text/event-stream")
			return req, nil
		},
		valid: func(b []byte) bool { return bytes.Contains(b, rowMarker) && !bytes.Contains(b, errMarker) },
	}
}

type caseResult struct {
	Replicas            int            `json:"replicas"`
	Channel             string         `json:"channel"`
	Requests            int            `json:"requests"`
	OK                  int            `json:"ok"`
	Errors              int            `json:"errors"`
	Status              map[string]int `json:"statusCounts"`
	TransportErrors     int            `json:"transportErrors"`
	FirstTransportError string         `json:"firstTransportError,omitempty"`
	InvalidBodies       int            `json:"invalidBodies"`
	ElapsedSec          float64        `json:"elapsedSec"`
	ReqPerSec           float64        `json:"reqPerSec"`
	MeanMs              float64        `json:"meanMs"`
	P50Ms               float64        `json:"p50Ms"`
	P95Ms               float64        `json:"p95Ms"`
	P99Ms               float64        `json:"p99Ms"`
	MaxMs               float64        `json:"maxMs"`
	UpstreamRequests    []int64        `json:"upstreamRequests"`
}

type workerStats struct {
	lat       []int64
	status    map[int]int
	transport int
	invalid   int
	firstErr  string
}

func drive(ctx context.Context, base, token string, ch channel, conc int, d time.Duration, seq *atomic.Int64, hc *http.Client, record bool) ([]workerStats, time.Duration) {
	stats := make([]workerStats, conc)
	deadline := time.Now().Add(d)
	start := time.Now()
	var wg sync.WaitGroup
	for w := 0; w < conc; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			st := &stats[w]
			st.status = map[int]int{}
			if record {
				st.lat = make([]int64, 0, 1<<16)
			}
			for ctx.Err() == nil && time.Now().Before(deadline) {
				req, err := ch.build(base, token, seq.Add(1))
				if err != nil {
					st.transport++
					continue
				}
				t0 := time.Now()
				resp, err := hc.Do(req)
				var body []byte
				if err == nil {
					body, err = io.ReadAll(resp.Body)
					_ = resp.Body.Close()
				}
				elapsed := time.Since(t0)
				if err != nil {
					st.transport++
					if st.firstErr == "" {
						st.firstErr = err.Error()
					}
					continue
				}
				st.status[resp.StatusCode]++
				if resp.StatusCode/100 == 2 && !ch.valid(body) {
					st.invalid++
				}
				if record {
					st.lat = append(st.lat, elapsed.Nanoseconds())
				}
			}
		}()
	}
	wg.Wait()
	return stats, time.Since(start)
}

func measure(ctx context.Context, rr *roundRobin, base, token string, ch channel, replicas int, o options) caseResult {
	hc := &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{MaxIdleConns: o.concurrency * 2, MaxIdleConnsPerHost: o.concurrency * 2, DisableCompression: true}}
	defer hc.CloseIdleConnections()
	var seq atomic.Int64
	drive(ctx, base, token, ch, o.concurrency, o.warmup, &seq, hc, false)
	before := rr.snapshot()
	stats, elapsed := drive(ctx, base, token, ch, o.concurrency, o.duration, &seq, hc, true)
	after := rr.snapshot()

	res := caseResult{Replicas: replicas, Channel: ch.name, Status: map[string]int{}, ElapsedSec: elapsed.Seconds()}
	var all []int64
	for _, st := range stats {
		all = append(all, st.lat...)
		res.TransportErrors += st.transport
		res.InvalidBodies += st.invalid
		if res.FirstTransportError == "" {
			res.FirstTransportError = st.firstErr
		}
		for code, n := range st.status {
			res.Status[strconv.Itoa(code)] += n
			if code/100 == 2 {
				res.OK += n
			}
		}
	}
	res.OK -= res.InvalidBodies
	res.Requests = len(all) + res.TransportErrors
	res.Errors = res.Requests - res.OK
	for i := range after {
		res.UpstreamRequests = append(res.UpstreamRequests, after[i]-before[i])
	}
	slices.Sort(all)
	if n := len(all); n > 0 {
		var sum int64
		for _, v := range all {
			sum += v
		}
		pct := func(p float64) float64 { return float64(all[min(n-1, int(float64(n)*p))]) / 1e6 }
		res.MeanMs, res.P50Ms, res.P95Ms, res.P99Ms, res.MaxMs = float64(sum)/float64(n)/1e6, pct(0.50), pct(0.95), pct(0.99), float64(all[n-1])/1e6
	}
	res.ReqPerSec = float64(res.OK) / res.ElapsedSec
	return res
}

// verifyReplica proves one replica serves both channels directly (no proxy),
// which fails the run early if a replica did not load the published catalog.
func verifyReplica(ctx context.Context, r *replica, token string, seedRows int) error {
	hc := &http.Client{Timeout: 15 * time.Second}
	for _, ch := range []channel{httpChannel(seedRows), mcpChannel(seedRows)} {
		req, err := ch.build(r.url(), token, 1)
		if err != nil {
			return err
		}
		resp, err := hc.Do(req.WithContext(ctx))
		if err != nil {
			return fmt.Errorf("%s on %s: %w", ch.name, r.name, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !ch.valid(body) {
			return fmt.Errorf("%s on %s: HTTP %d: %s", ch.name, r.name, resp.StatusCode, truncate(string(body), 400))
		}
	}
	return nil
}
