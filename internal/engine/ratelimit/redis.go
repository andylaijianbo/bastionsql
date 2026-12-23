package ratelimit

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

const redisKeyPrefix = "bastionsql:ratelimit:"

// redisIncrScript atomically increments the window bucket and sets its TTL on
// first use, so abandoned windows expire without a sweeper.
var redisIncrScript = redis.NewScript(`
local delta = tonumber(ARGV[2])
local c = redis.call('INCRBY', KEYS[1], delta)
if c == delta then
  redis.call('PEXPIRE', KEYS[1], ARGV[1] * 1000)
end
return c
`)

// RedisCounter implements Counter with Redis, for deployments that already run
// Redis or need rate limits shared across clusters that do not share PostgreSQL.
type RedisCounter struct {
	client redis.UniversalClient
	prefix string
	now    func() time.Time
}

// NewRedisCounter accepts a redis:// or rediss:// URL (see redis.ParseURL).
func NewRedisCounter(rawURL string) (*RedisCounter, error) {
	if rawURL == "" {
		return nil, fmt.Errorf("redis URL is required")
	}
	opts, err := redis.ParseURL(rawURL)
	if err != nil {
		return nil, fmt.Errorf("parse redis URL: %w", err)
	}
	client := redis.NewClient(opts)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := client.Ping(ctx).Err(); err != nil {
		_ = client.Close()
		return nil, fmt.Errorf("connect redis: %w", err)
	}
	return &RedisCounter{client: client, prefix: redisKeyPrefix, now: func() time.Time { return time.Now().UTC() }}, nil
}

func (r *RedisCounter) Now() time.Time { return r.now() }

func (r *RedisCounter) Increment(ctx context.Context, key string, winSecs int64) (int, error) {
	return r.Add(ctx, key, winSecs, 1)
}

func (r *RedisCounter) Get(ctx context.Context, key string, winSecs int64) (int, error) {
	if winSecs < 1 {
		winSecs = 1
	}
	bucket := r.now().Unix() / winSecs
	windowKey := r.prefix + key + ":" + strconv.FormatInt(bucket, 10)
	n, err := r.client.Get(ctx, windowKey).Int64()
	if errors.Is(err, redis.Nil) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return int(n), nil
}

func (r *RedisCounter) Add(ctx context.Context, key string, winSecs int64, delta int) (int, error) {
	if winSecs < 1 {
		winSecs = 1
	}
	if delta < 0 {
		delta = 0
	}
	bucket := r.now().Unix() / winSecs
	windowKey := r.prefix + key + ":" + strconv.FormatInt(bucket, 10)
	n, err := redisIncrScript.Run(ctx, r.client, []string{windowKey}, winSecs, delta).Int64()
	if err != nil {
		return 0, err
	}
	return int(n), nil
}

func (r *RedisCounter) Close() error { return r.client.Close() }
