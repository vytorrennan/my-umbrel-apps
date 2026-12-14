package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type backendState int

const (
	stateSleeping backendState = iota
	stateStarting
	stateAwake
	stateStopping
)

func (s backendState) String() string {
	switch s {
	case stateSleeping:
		return "sleeping"
	case stateStarting:
		return "starting"
	case stateAwake:
		return "awake"
	case stateStopping:
		return "stopping"
	default:
		return "unknown"
	}
}

type config struct {
	ListenPort        string
	BackendPort       string
	RedisPort         string
	RedisMaxMemory    string
	IdleTimeout       time.Duration
	DataDir           string
	CacheDir          string
	RedisDir          string
	RetryWakeFile     string
	IconPath          string
	NodeMaxOldSpaceMB string
	CacheEnabled      bool
	ManifestTTL       time.Duration
	CatalogTTL        time.Duration
	SearchTTL         time.Duration
	MetaTTL           time.Duration
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envDuration(key string, fallback time.Duration) time.Duration {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			return d
		}
		if secs, err := strconv.Atoi(v); err == nil && secs > 0 {
			return time.Duration(secs) * time.Second
		}
	}
	return fallback
}

func loadConfig() config {
	dataDir := envOr("GATE_DATA_DIR", "/app/addon/data")
	return config{
		ListenPort:        envOr("PORT", "3232"),
		BackendPort:       envOr("GATE_BACKEND_PORT", "3233"),
		RedisPort:         envOr("GATE_REDIS_PORT", "6379"),
		RedisMaxMemory:    envOr("GATE_REDIS_MAXMEMORY", "16mb"),
		IdleTimeout:       envDuration("GATE_IDLE_SECONDS", 120*time.Second),
		DataDir:           dataDir,
		CacheDir:          filepath.Join(dataDir, "gate-cache"),
		RedisDir:          filepath.Join(dataDir, "redis-lite"),
		RetryWakeFile:     filepath.Join(dataDir, "gate-next-retry"),
		IconPath:          envOr("GATE_ICON_PATH", "/app/public/umbrel-icon.svg"),
		NodeMaxOldSpaceMB: envOr("GATE_NODE_MAX_OLD_SPACE_MB", "224"),
		CacheEnabled:      strings.ToLower(envOr("GATE_CACHE_ENABLED", "true")) != "false",
		ManifestTTL:       envDuration("GATE_CACHE_MANIFEST_TTL", 12*time.Hour),
		CatalogTTL:        envDuration("GATE_CACHE_CATALOG_TTL", 4*time.Hour),
		SearchTTL:         envDuration("GATE_CACHE_SEARCH_TTL", 30*time.Minute),
		MetaTTL:           envDuration("GATE_CACHE_META_TTL", 12*time.Hour),
	}
}

type gate struct {
	cfg cfgHolder

	mu           sync.Mutex
	state        backendState
	shuttingDown bool
	readyCh      chan struct{}
	stoppedCh    chan struct{}
	bootCancel   context.CancelFunc
	startErr     error
	lastActivity time.Time
	inFlight     int64
	nodeCmd      *exec.Cmd
	redisCmd     *exec.Cmd
	nodeDone     chan struct{}
	redisDone    chan struct{}
	retryTimer   *time.Timer

	genMu       sync.Mutex
	cacheGen    atomic.Int64
	cacheHits   atomic.Int64
	cacheMisses atomic.Int64
	wakes       atomic.Int64
	lastWakeMs  atomic.Int64

	proxy      *httputil.ReverseProxy
	httpClient *http.Client
}

type cfgHolder = config

func newGate(cfg config) *gate {
	target, _ := url.Parse("http://127.0.0.1:" + cfg.BackendPort)
	transport := &http.Transport{
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     30 * time.Second,
	}
	rp := httputil.NewSingleHostReverseProxy(target)
	rp.Transport = transport
	rp.FlushInterval = -1
	origDirector := rp.Director
	rp.Director = func(req *http.Request) {
		origHost := req.Host
		origDirector(req)
		req.Host = origHost
		if req.Header.Get("X-Forwarded-Host") == "" && origHost != "" {
			req.Header.Set("X-Forwarded-Host", origHost)
		}
	}
	rp.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		if errors.Is(err, context.Canceled) {
			return
		}
		log.Printf("[aio-gate] proxy error on %s %s: %v", r.Method, r.URL.Path, err)
		http.Error(w, "AIOMetadata backend error", http.StatusBadGateway)
	}

	g := &gate{
		cfg:          cfg,
		state:        stateSleeping,
		lastActivity: time.Now(),
		proxy:        rp,
		httpClient: &http.Client{
			Transport: transport,
			Timeout:   60 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
	g.initCacheGen()
	return g
}

func (g *gate) writeGenFileLocked(val int64) {
	genFile := filepath.Join(g.cfg.CacheDir, ".gen")
	tmp := fmt.Sprintf("%s.tmp.%d", genFile, val)
	if err := os.WriteFile(tmp, []byte(strconv.FormatInt(val, 10)), 0o644); err != nil {
		log.Printf("[aio-gate] failed to write cache gen temp file: %v", err)
		return
	}
	if err := os.Rename(tmp, genFile); err != nil {
		log.Printf("[aio-gate] failed to commit cache gen file: %v", err)
		_ = os.Remove(tmp)
	}
}

func (g *gate) initCacheGen() {
	g.genMu.Lock()
	genFile := filepath.Join(g.cfg.CacheDir, ".gen")
	if raw, err := os.ReadFile(genFile); err == nil {
		if v, err := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64); err == nil && v > 0 {
			g.cacheGen.Store(v)
			g.genMu.Unlock()
			go g.cleanupOldCacheGens()
			return
		}
	}
	v := time.Now().UnixNano()
	if v <= 0 {
		v = 1
	}
	g.cacheGen.Store(v)
	g.writeGenFileLocked(v)
	g.genMu.Unlock()
	go g.cleanupOldCacheGens()
}

func (g *gate) rotateCacheGen() {
	g.genMu.Lock()
	next := g.cacheGen.Add(1)
	g.writeGenFileLocked(next)
	g.genMu.Unlock()
	go g.cleanupOldCacheGens()
}

func (g *gate) cleanupOldCacheGens() {
	current := g.cacheGen.Load()
	entries, err := os.ReadDir(g.cfg.CacheDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, "g") {
			continue
		}
		n, err := strconv.ParseInt(name[1:], 10, 64)
		if err != nil || n >= current {
			continue
		}
		_ = os.RemoveAll(filepath.Join(g.cfg.CacheDir, name))
	}
}

// ---------- Disk HTTP Cache ----------

var cacheMagic = [4]byte{'A', 'I', 'O', 'G'}

type cachedHeaders struct {
	ContentType  string   `json:"ct,omitempty"`
	CacheControl []string `json:"cc,omitempty"`
	CORSOrigin   string   `json:"ao,omitempty"`
	CORSHeaders  string   `json:"ah,omitempty"`
	ETag         string   `json:"et,omitempty"`
}

func (g *gate) cacheTTLForRequest(r *http.Request) (time.Duration, bool) {
	if !g.cfg.CacheEnabled || r.Method != http.MethodGet {
		return 0, false
	}
	p := r.URL.Path
	if strings.HasPrefix(p, "/api/") || strings.HasPrefix(p, "/dashboard") || strings.HasPrefix(p, "/configure") || strings.HasPrefix(p, "/_gate/") {
		return 0, false
	}
	if strings.Contains(strings.ToLower(r.Header.Get("Cache-Control")), "no-cache") {
		return 0, false
	}
	if r.URL.Query().Get("_nocache") == "1" {
		return 0, false
	}
	if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
		return 0, false
	}
	switch {
	case strings.HasSuffix(p, "/manifest.json"):
		return g.cfg.ManifestTTL, true
	case strings.Contains(p, "/catalog/"):
		if strings.Contains(p, "search=") || strings.Contains(r.URL.RawQuery, "search=") {
			return g.cfg.SearchTTL, true
		}
		return g.cfg.CatalogTTL, true
	case strings.Contains(p, "/meta/"):
		return g.cfg.MetaTTL, true
	default:
		return 0, false
	}
}

// effectiveCacheTTL enforces origin-side caching rules for AIOMetadata's
// addon endpoints. Upstream intentionally sends "no-cache, must-revalidate, max-age=0"
// on normal /catalog/ and /meta/ responses (and "no-store" on /manifest.json)
// to prevent external clients/CDNs from caching across profile edits; aio-gate
// acts as the origin-side cache and invalidates via rotateCacheGen on mutations.
// Superseded searches send "Cache-Control: no-store" on /catalog/ and must not be cached.
func effectiveCacheTTL(reqPath string, hdr http.Header, fallback time.Duration) (time.Duration, bool) {
	if len(hdr.Values("Set-Cookie")) > 0 {
		return 0, false
	}
	for _, raw := range hdr.Values("Vary") {
		for _, tok := range strings.Split(raw, ",") {
			v := strings.ToLower(strings.TrimSpace(tok))
			if v == "" || v == "accept-encoding" {
				continue
			}
			return 0, false
		}
	}

	isManifest := strings.HasSuffix(reqPath, "/manifest.json")
	maxAgeSecs := -1
	sMaxAgeSeen := false
	sMaxAgeSecs := -1
	for _, raw := range hdr.Values("Cache-Control") {
		for _, part := range strings.Split(raw, ",") {
			part = strings.TrimSpace(part)
			if part == "" {
				continue
			}
			name, val, hasEq := strings.Cut(part, "=")
			name = strings.ToLower(strings.TrimSpace(name))
			val = strings.Trim(strings.TrimSpace(val), `"`)
			switch name {
			case "private":
				return 0, false
			case "no-store":
				if !isManifest {
					return 0, false
				}
			case "s-maxage":
				if hasEq {
					if secs, err := strconv.Atoi(val); err == nil && secs >= 0 {
						sMaxAgeSeen = true
						if sMaxAgeSecs < 0 || secs < sMaxAgeSecs {
							sMaxAgeSecs = secs
						}
					}
				}
			case "max-age":
				if hasEq {
					if secs, err := strconv.Atoi(val); err == nil && secs > 0 {
						if maxAgeSecs < 0 || secs < maxAgeSecs {
							maxAgeSecs = secs
						}
					}
				}
			}
		}
	}

	ttl := fallback
	if sMaxAgeSeen {
		if sMaxAgeSecs == 0 {
			if !isManifest {
				return 0, false
			}
		} else if d := time.Duration(sMaxAgeSecs) * time.Second; d < ttl {
			ttl = d
		}
	} else if maxAgeSecs > 0 {
		if d := time.Duration(maxAgeSecs) * time.Second; d < ttl {
			ttl = d
		}
	}
	if ttl <= 0 {
		return 0, false
	}
	return ttl, true
}

func shouldInvalidateCache(reqPath string) bool {
	if strings.HasPrefix(reqPath, "/stremio/") ||
		strings.Contains(reqPath, "/playback") ||
		reqPath == "/api/flixpatrol/probe" ||
		reqPath == "/api/auth/login" {
		return false
	}
	return true
}

func cacheKeyForRequest(r *http.Request) string {
	return strings.ToLower(strings.TrimSpace(r.Host)) + "\x00" + r.URL.RequestURI()
}

func (g *gate) cacheFilePath(gen int64, key string) string {
	sum := sha256.Sum256([]byte(key))
	hexStr := hex.EncodeToString(sum[:])
	return filepath.Join(g.cfg.CacheDir, fmt.Sprintf("g%d", gen), hexStr[:2], hexStr+".gz")
}

func (g *gate) tryServeCache(w http.ResponseWriter, r *http.Request) bool {
	gen := g.cacheGen.Load()
	path := g.cacheFilePath(gen, cacheKeyForRequest(r))
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()

	var hdr [16]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		_ = os.Remove(path)
		return false
	}
	if !bytes.Equal(hdr[0:4], cacheMagic[:]) {
		_ = os.Remove(path)
		return false
	}
	expUnix := int64(binary.BigEndian.Uint64(hdr[4:12]))
	if time.Now().Unix() >= expUnix {
		_ = os.Remove(path)
		return false
	}
	metaLen := binary.BigEndian.Uint32(hdr[12:16])
	if metaLen > 16*1024 {
		_ = os.Remove(path)
		return false
	}
	metaBuf := make([]byte, metaLen)
	if _, err := io.ReadFull(f, metaBuf); err != nil {
		_ = os.Remove(path)
		return false
	}
	var ch cachedHeaders
	if err := json.Unmarshal(metaBuf, &ch); err != nil {
		_ = os.Remove(path)
		return false
	}

	if ch.ContentType != "" {
		w.Header().Set("Content-Type", ch.ContentType)
	} else {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
	}
	for _, cc := range ch.CacheControl {
		if cc != "" {
			w.Header().Add("Cache-Control", cc)
		}
	}
	if ch.CORSOrigin != "" {
		w.Header().Set("Access-Control-Allow-Origin", ch.CORSOrigin)
	} else {
		w.Header().Set("Access-Control-Allow-Origin", "*")
	}
	if ch.CORSHeaders != "" {
		w.Header().Set("Access-Control-Allow-Headers", ch.CORSHeaders)
	}
	if ch.ETag != "" {
		w.Header().Set("ETag", ch.ETag)
	}
	w.Header().Set("X-AIO-Gate", "HIT")

	acceptsGzip := strings.Contains(strings.ToLower(r.Header.Get("Accept-Encoding")), "gzip")
	if acceptsGzip {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Add("Vary", "Accept-Encoding")
		w.WriteHeader(http.StatusOK)
		_, _ = io.Copy(w, f)
	} else {
		gz, err := gzip.NewReader(f)
		if err != nil {
			_ = os.Remove(path)
			return false
		}
		defer gz.Close()
		w.WriteHeader(http.StatusOK)
		_, _ = io.Copy(w, gz)
	}

	g.cacheHits.Add(1)
	return true
}

func (g *gate) writeCacheFile(gen int64, key string, ttl time.Duration, ch cachedHeaders, body []byte) {
	if len(body) == 0 || len(body) > maxCacheBytes {
		return
	}
	if g.cacheGen.Load() != gen {
		return
	}
	path := g.cacheFilePath(gen, key)
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return
	}
	metaBytes, err := json.Marshal(ch)
	if err != nil {
		return
	}

	tmpPath := fmt.Sprintf("%s.tmp.%d", path, time.Now().UnixNano())
	f, err := os.Create(tmpPath)
	if err != nil {
		return
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = f.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	bw := bufio.NewWriter(f)
	var hdr [16]byte
	copy(hdr[0:4], cacheMagic[:])
	binary.BigEndian.PutUint64(hdr[4:12], uint64(time.Now().Add(ttl).Unix()))
	binary.BigEndian.PutUint32(hdr[12:16], uint32(len(metaBytes)))
	if _, err := bw.Write(hdr[:]); err != nil {
		return
	}
	if _, err := bw.Write(metaBytes); err != nil {
		return
	}
	gz, err := gzip.NewWriterLevel(bw, gzip.BestSpeed)
	if err != nil {
		return
	}
	if _, err := gz.Write(body); err != nil {
		return
	}
	if err := gz.Close(); err != nil {
		return
	}
	if err := bw.Flush(); err != nil {
		return
	}
	if err := f.Close(); err != nil {
		return
	}
	cleanup = false
	_ = os.Rename(tmpPath, path)
}

func (g *gate) sweepExpiredCache() {
	now := time.Now().Unix()
	activeDir := filepath.Join(g.cfg.CacheDir, fmt.Sprintf("g%d", g.cacheGen.Load()))
	_ = filepath.WalkDir(activeDir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".gz") {
			return nil
		}
		f, err := os.Open(p)
		if err != nil {
			return nil
		}
		var hdr [12]byte
		_, rerr := io.ReadFull(f, hdr[:])
		_ = f.Close()
		if rerr != nil || !bytes.Equal(hdr[0:4], cacheMagic[:]) {
			_ = os.Remove(p)
			return nil
		}
		exp := int64(binary.BigEndian.Uint64(hdr[4:12]))
		if now >= exp {
			_ = os.Remove(p)
		}
		return nil
	})
}

// ---------- Backend Lifecycle Management ----------

func (g *gate) acquireBackend(ctx context.Context) error {
	for {
		g.mu.Lock()
		if g.shuttingDown {
			g.mu.Unlock()
			return errors.New("gate is shutting down")
		}
		switch g.state {
		case stateAwake:
			if childExited(g.nodeDone) || childExited(g.redisDone) {
				nodeCmd, nodeDone := g.nodeCmd, g.nodeDone
				redisCmd, redisDone := g.redisCmd, g.redisDone
				g.state = stateStopping
				g.stoppedCh = make(chan struct{})
				stoppedCh := g.stoppedCh
				g.mu.Unlock()
				go g.cleanupDeadBackend(nodeCmd, nodeDone, redisCmd, redisDone, stoppedCh)
				select {
				case <-stoppedCh:
					continue
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			g.inFlight++
			g.lastActivity = time.Now()
			g.mu.Unlock()
			return nil

		case stateStarting:
			ch := g.readyCh
			g.mu.Unlock()
			select {
			case <-ch:
				// Loop and re-check state/error
				g.mu.Lock()
				err := g.startErr
				st := g.state
				g.mu.Unlock()
				if st == stateAwake {
					continue
				}
				if err != nil {
					return err
				}
				continue
			case <-ctx.Done():
				return ctx.Err()
			}

		case stateStopping:
			ch := g.stoppedCh
			g.mu.Unlock()
			select {
			case <-ch:
				continue
			case <-ctx.Done():
				return ctx.Err()
			}

		case stateSleeping:
			bootCtx, bootCancel := context.WithCancel(context.Background())
			g.state = stateStarting
			g.readyCh = make(chan struct{})
			g.bootCancel = bootCancel
			g.startErr = nil
			g.mu.Unlock()
			go g.startBackend(bootCtx)
			continue
		}
	}
}

func (g *gate) releaseBackend() {
	g.mu.Lock()
	if g.inFlight > 0 {
		g.inFlight--
	}
	g.lastActivity = time.Now()
	g.mu.Unlock()
}

func (g *gate) startBackend(bootCtx context.Context) {
	startedAt := time.Now()
	log.Printf("[aio-gate] Waking AIOMetadata backend (Redis + Node)...")

	if err := os.MkdirAll(g.cfg.RedisDir, 0o755); err != nil {
		g.failStart(fmt.Errorf("mkdir redis dir: %w", err))
		return
	}

	// 1. Start lightweight local Redis
	redisCmd := exec.Command(
		"redis-server",
		"--bind", "127.0.0.1",
		"--port", g.cfg.RedisPort,
		"--dir", g.cfg.RedisDir,
		"--dbfilename", "dump.rdb",
		"--save", "",
		"--appendonly", "no",
		"--maxmemory", g.cfg.RedisMaxMemory,
		"--maxmemory-policy", "volatile-lfu",
		"--lazyfree-lazy-eviction", "yes",
		"--lazyfree-lazy-expire", "yes",
		"--lazyfree-lazy-server-del", "yes",
		"--activedefrag", "yes",
		"--loglevel", "warning",
	)
	redisCmd.Stdout = os.Stdout
	redisCmd.Stderr = os.Stderr
	redisCmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := redisCmd.Start(); err != nil {
		g.failStart(fmt.Errorf("start redis-server: %w", err))
		return
	}
	redisDone := make(chan struct{})
	go func() {
		_ = redisCmd.Wait()
		close(redisDone)
	}()

	if err := waitTCP(bootCtx, "127.0.0.1:"+g.cfg.RedisPort, 5*time.Second, redisDone); err != nil {
		stopProcess(redisCmd, redisDone, 3*time.Second)
		g.failStart(fmt.Errorf("redis did not become ready: %w", err))
		return
	}

	// 2. Start slimmed AIOMetadata Node process
	nodeCmd := exec.Command(
		"node",
		"--expose-gc",
		"--optimize-for-size",
		"--max-old-space-size="+g.cfg.NodeMaxOldSpaceMB,
		"--require", "/app/lite/preload.js",
		"/app/dist/server/server.js",
	)
	nodeCmd.Dir = "/app"
	nodeCmd.Env = buildBackendEnv(g.cfg)
	nodeCmd.Stdout = os.Stdout
	nodeCmd.Stderr = os.Stderr
	nodeCmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := nodeCmd.Start(); err != nil {
		stopRedis(g.cfg.RedisPort, redisCmd, redisDone, time.Now().Add(4*time.Second))
		g.failStart(fmt.Errorf("start node: %w", err))
		return
	}
	nodeDone := make(chan struct{})
	go func() {
		_ = nodeCmd.Wait()
		close(nodeDone)
	}()

	// Wait for /health/ready (aborts promptly if bootCtx is cancelled or either child exits)
	if err := waitHTTPReady(bootCtx, "http://127.0.0.1:"+g.cfg.BackendPort+"/health/ready", 90*time.Second, nodeDone, redisDone); err != nil {
		deadline := time.Now().Add(5 * time.Second)
		stopProcess(nodeCmd, nodeDone, 3*time.Second)
		stopRedis(g.cfg.RedisPort, redisCmd, redisDone, deadline)
		g.failStart(fmt.Errorf("node did not become ready: %w", err))
		return
	}

	elapsed := time.Since(startedAt)

	g.mu.Lock()
	g.bootCancel = nil
	if childExited(nodeDone) || childExited(redisDone) {
		g.mu.Unlock()
		deadline := time.Now().Add(4 * time.Second)
		stopProcess(nodeCmd, nodeDone, 2*time.Second)
		stopRedis(g.cfg.RedisPort, redisCmd, redisDone, deadline)
		g.failStart(errors.New("child exited before backend could be published"))
		return
	}
	if g.shuttingDown {
		g.state = stateStopping
		g.stoppedCh = make(chan struct{})
		readyCh := g.readyCh
		g.mu.Unlock()
		close(readyCh)
		deadline := time.Now().Add(6 * time.Second)
		stopProcess(nodeCmd, nodeDone, 3*time.Second)
		stopRedis(g.cfg.RedisPort, redisCmd, redisDone, deadline)
		g.mu.Lock()
		g.state = stateSleeping
		stoppedCh := g.stoppedCh
		g.mu.Unlock()
		close(stoppedCh)
		return
	}
	g.redisCmd = redisCmd
	g.redisDone = redisDone
	g.nodeCmd = nodeCmd
	g.nodeDone = nodeDone
	g.lastActivity = time.Now()
	g.state = stateAwake
	readyCh := g.readyCh
	g.mu.Unlock()

	g.wakes.Add(1)
	g.lastWakeMs.Store(elapsed.Milliseconds())
	log.Printf("[aio-gate] Backend awake in %dms", elapsed.Milliseconds())
	close(readyCh)

	// Watch BOTH children for unexpected exits while awake
	go g.watchBackend(nodeCmd, nodeDone, redisCmd, redisDone)
}

func childExited(done <-chan struct{}) bool {
	if done == nil {
		return true
	}
	select {
	case <-done:
		return true
	default:
		return false
	}
}

func (g *gate) cleanupDeadBackend(nodeCmd *exec.Cmd, nodeDone chan struct{}, redisCmd *exec.Cmd, redisDone chan struct{}, stoppedCh chan struct{}) {
	deadline := time.Now().Add(4 * time.Second)
	if !childExited(nodeDone) {
		stopProcess(nodeCmd, nodeDone, 2*time.Second)
	}
	if !childExited(redisDone) {
		stopRedis(g.cfg.RedisPort, redisCmd, redisDone, deadline)
	}
	runtime.GC()
	debug.FreeOSMemory()

	g.mu.Lock()
	g.nodeCmd = nil
	g.redisCmd = nil
	g.nodeDone = nil
	g.redisDone = nil
	g.state = stateSleeping
	g.mu.Unlock()
	close(stoppedCh)
}

func (g *gate) failStart(err error) {
	log.Printf("[aio-gate] Backend wake failed: %v", err)
	g.mu.Lock()
	g.bootCancel = nil
	g.startErr = err
	g.state = stateSleeping
	readyCh := g.readyCh
	g.mu.Unlock()
	close(readyCh)
}

func (g *gate) watchBackend(nodeCmd *exec.Cmd, nodeDone chan struct{}, redisCmd *exec.Cmd, redisDone chan struct{}) {
	var dead string
	select {
	case <-nodeDone:
		dead = "node"
	case <-redisDone:
		dead = "redis"
	}
	g.mu.Lock()
	if g.state != stateAwake || g.nodeCmd != nodeCmd || g.redisCmd != redisCmd {
		g.mu.Unlock()
		return
	}
	log.Printf("[aio-gate] %s exited unexpectedly; stopping sibling and returning to sleep", dead)
	g.state = stateStopping
	g.stoppedCh = make(chan struct{})
	g.mu.Unlock()

	if dead == "redis" {
		stopProcess(nodeCmd, nodeDone, 4*time.Second)
	} else {
		stopRedis(g.cfg.RedisPort, redisCmd, redisDone, time.Now().Add(4*time.Second))
	}
	runtime.GC()
	debug.FreeOSMemory()

	g.mu.Lock()
	g.nodeCmd = nil
	g.redisCmd = nil
	g.nodeDone = nil
	g.redisDone = nil
	g.state = stateSleeping
	stoppedCh := g.stoppedCh
	g.mu.Unlock()
	close(stoppedCh)
}

func (g *gate) sleepBackend(reason string, requireIdle bool, deadline time.Time) bool {
	g.mu.Lock()
	if g.state != stateAwake {
		g.mu.Unlock()
		return false
	}
	if requireIdle && (g.shuttingDown || g.inFlight > 0 || time.Since(g.lastActivity) < g.cfg.IdleTimeout) {
		g.mu.Unlock()
		return false
	}
	g.state = stateStopping
	g.stoppedCh = make(chan struct{})
	nodeCmd := g.nodeCmd
	nodeDone := g.nodeDone
	redisCmd := g.redisCmd
	redisDone := g.redisDone
	g.mu.Unlock()

	log.Printf("[aio-gate] Putting backend to sleep (%s)...", reason)
	nodeGrace := 3500 * time.Millisecond
	if rem := time.Until(deadline) / 2; rem < nodeGrace {
		nodeGrace = rem
	}
	if nodeGrace < 250*time.Millisecond {
		nodeGrace = 250 * time.Millisecond
	}
	stopProcess(nodeCmd, nodeDone, nodeGrace)
	stopRedis(g.cfg.RedisPort, redisCmd, redisDone, deadline)

	runtime.GC()
	debug.FreeOSMemory()

	g.mu.Lock()
	g.nodeCmd = nil
	g.redisCmd = nil
	g.nodeDone = nil
	g.redisDone = nil
	g.state = stateSleeping
	stoppedCh := g.stoppedCh
	g.mu.Unlock()
	close(stoppedCh)
	log.Printf("[aio-gate] Backend sleeping (memory released)")
	return true
}

func (g *gate) shutdownBackend(reason string, deadline time.Time) {
	g.mu.Lock()
	g.shuttingDown = true
	if g.retryTimer != nil {
		g.retryTimer.Stop()
		g.retryTimer = nil
	}
	if g.bootCancel != nil {
		g.bootCancel()
	}
	for {
		switch g.state {
		case stateSleeping:
			g.mu.Unlock()
			return
		case stateStarting:
			ch := g.readyCh
			g.mu.Unlock()
			rem := time.Until(deadline)
			if rem <= 0 {
				return
			}
			select {
			case <-ch:
			case <-time.After(rem):
				return
			}
			g.mu.Lock()
			continue
		case stateStopping:
			ch := g.stoppedCh
			g.mu.Unlock()
			rem := time.Until(deadline)
			if rem <= 0 {
				return
			}
			select {
			case <-ch:
			case <-time.After(rem):
				return
			}
			g.mu.Lock()
			continue
		case stateAwake:
			g.mu.Unlock()
			g.sleepBackend(reason, false, deadline)
			g.mu.Lock()
			continue
		}
	}
}

type sleepCheckResp struct {
	Pending  int    `json:"pending"`
	NextAtMs *int64 `json:"nextAtMs"`
}

func (g *gate) checkTrackerOutbox() (sleepCheckResp, error) {
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + g.cfg.BackendPort + "/_lite/sleep-check")
	if err != nil {
		return sleepCheckResp{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return sleepCheckResp{}, fmt.Errorf("sleep-check status %d", resp.StatusCode)
	}
	var out sleepCheckResp
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&out); err != nil {
		return sleepCheckResp{}, err
	}
	return out, nil
}

func (g *gate) persistRetryWake(nextAtMs int64) error {
	tmp := fmt.Sprintf("%s.tmp.%d", g.cfg.RetryWakeFile, time.Now().UnixNano())
	if err := os.WriteFile(tmp, []byte(strconv.FormatInt(nextAtMs, 10)), 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, g.cfg.RetryWakeFile); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (g *gate) clearRetryWakeFile() {
	_ = os.Remove(g.cfg.RetryWakeFile)
}

func (g *gate) restorePersistedRetryWake() {
	raw, err := os.ReadFile(g.cfg.RetryWakeFile)
	if err != nil {
		return
	}
	nextAtMs, err := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64)
	if err != nil || nextAtMs <= 0 {
		g.clearRetryWakeFile()
		return
	}
	delay := time.Until(time.UnixMilli(nextAtMs))
	if delay < time.Second {
		delay = time.Second
	}
	log.Printf("[aio-gate] Restored persisted tracker_outbox wake in %s", delay.Round(time.Second))
	g.scheduleRetryWake(delay)
}

func (g *gate) scheduleRetryWake(delay time.Duration) {
	if delay < time.Second {
		delay = time.Second
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.shuttingDown {
		return
	}
	if g.retryTimer != nil {
		g.retryTimer.Stop()
	}
	g.retryTimer = time.AfterFunc(delay, func() {
		log.Printf("[aio-gate] Waking backend for pending tracker_outbox retry")
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		if err := g.acquireBackend(ctx); err == nil {
			// Keep the durable retry marker until a subsequent outbox check confirms pending == 0
			g.releaseBackend()
		}
	})
}

func (g *gate) idleLoop(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			g.mu.Lock()
			candidate := !g.shuttingDown && g.state == stateAwake && g.inFlight == 0 && time.Since(g.lastActivity) >= g.cfg.IdleTimeout
			g.mu.Unlock()
			if !candidate {
				continue
			}
			outbox, err := g.checkTrackerOutbox()
			if err != nil {
				log.Printf("[aio-gate] Outbox sleep-check failed (%v); keeping backend awake", err)
				continue
			}
			if outbox.Pending > 0 && outbox.NextAtMs != nil {
				delay := time.Until(time.UnixMilli(*outbox.NextAtMs))
				if delay <= g.cfg.IdleTimeout {
					// Retry is due soon; keep Node awake to deliver it
					continue
				}
				// Persist wake deadline BEFORE sleeping so a shutdown mid-sleep never loses it
				if err := g.persistRetryWake(*outbox.NextAtMs); err != nil {
					log.Printf("[aio-gate] Failed to persist tracker retry wake (%v); keeping backend awake", err)
					continue
				}
				if g.sleepBackend(fmt.Sprintf("idle for %s; next tracker retry in %s", g.cfg.IdleTimeout, delay.Round(time.Second)), true, time.Now().Add(8*time.Second)) {
					g.scheduleRetryWake(delay)
				}
				continue
			}
			g.clearRetryWakeFile()
			g.sleepBackend(fmt.Sprintf("idle for %s", g.cfg.IdleTimeout), true, time.Now().Add(8*time.Second))
		}
	}
}

func (g *gate) cacheGCLoop(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			g.sweepExpiredCache()
		}
	}
}

func buildBackendEnv(cfg config) []string {
	overrides := map[string]string{
		"PORT":            cfg.BackendPort,
		"REDIS_URL":       "redis://127.0.0.1:" + cfg.RedisPort,
		"REDIS_AUTOTUNE":  "false",
	}
	var env []string
	for _, kv := range os.Environ() {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if _, skip := overrides[k]; skip {
			continue
		}
		env = append(env, kv)
	}
	for k, v := range overrides {
		env = append(env, k+"="+v)
	}
	return env
}

func waitTCP(ctx context.Context, addr string, timeout time.Duration, exited <-chan struct{}) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-exited:
			return errors.New("process exited before listening")
		default:
		}
		c, err := net.DialTimeout("tcp", addr, 200*time.Millisecond)
		if err == nil {
			_ = c.Close()
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-exited:
			return errors.New("process exited before listening")
		case <-time.After(25 * time.Millisecond):
		}
	}
	return errors.New("timeout waiting for TCP port")
}

func waitHTTPReady(ctx context.Context, urlStr string, timeout time.Duration, nodeExited, redisExited <-chan struct{}) error {
	client := &http.Client{Timeout: 1 * time.Second}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-nodeExited:
			return errors.New("node exited before becoming ready")
		case <-redisExited:
			return errors.New("redis exited before node became ready")
		default:
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, urlStr, nil)
		if err != nil {
			return err
		}
		resp, err := client.Do(req)
		if err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-nodeExited:
			return errors.New("node exited before becoming ready")
		case <-redisExited:
			return errors.New("redis exited before node became ready")
		case <-time.After(50 * time.Millisecond):
		}
	}
	return errors.New("timeout waiting for /health/ready")
}

func stopProcess(cmd *exec.Cmd, done <-chan struct{}, grace time.Duration) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	if grace < 100*time.Millisecond {
		grace = 100 * time.Millisecond
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	select {
	case <-done:
		return
	case <-time.After(grace):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		select {
		case <-done:
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func stopRedis(port string, cmd *exec.Cmd, done <-chan struct{}, deadline time.Time) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	// Bounded RDB save on clean shutdown within the shared deadline
	saveBudget := 2 * time.Second
	if rem := time.Until(deadline) / 2; rem < saveBudget {
		saveBudget = rem
	}
	if saveBudget >= 250*time.Millisecond {
		ctx, cancel := context.WithTimeout(context.Background(), saveBudget)
		shut := exec.CommandContext(ctx, "redis-cli", "-h", "127.0.0.1", "-p", port, "SHUTDOWN", "SAVE")
		_ = shut.Run()
		cancel()
	}
	waitBudget := time.Until(deadline)
	if waitBudget < 200*time.Millisecond {
		waitBudget = 200 * time.Millisecond
	}
	select {
	case <-done:
		return
	case <-time.After(waitBudget / 2):
		stopProcess(cmd, done, waitBudget/2)
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status    int
	onSuccess func()
	fired     bool
}

func (sr *statusRecorder) maybeInvalidate(code int) {
	if !sr.fired && sr.onSuccess != nil && code > 0 && code < 400 {
		sr.fired = true
		sr.onSuccess()
	}
}

func (sr *statusRecorder) WriteHeader(code int) {
	if sr.status == 0 {
		sr.status = code
		sr.maybeInvalidate(code)
	}
	sr.ResponseWriter.WriteHeader(code)
}

func (sr *statusRecorder) Write(b []byte) (int, error) {
	if sr.status == 0 {
		sr.status = http.StatusOK
		sr.maybeInvalidate(http.StatusOK)
	}
	return sr.ResponseWriter.Write(b)
}

func (sr *statusRecorder) Unwrap() http.ResponseWriter {
	return sr.ResponseWriter
}

func (sr *statusRecorder) Flush() {
	if f, ok := sr.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (sr *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := sr.ResponseWriter.(http.Hijacker); ok {
		return h.Hijack()
	}
	return nil, nil, errors.New("hijack not supported")
}

// ---------- HTTP Handler ----------

func (g *gate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Block internal backend hook from external callers
	if strings.HasPrefix(r.URL.Path, "/_lite/") {
		http.NotFound(w, r)
		return
	}

	// 1. Instant zero-wake endpoints
	switch r.URL.Path {
	case "/health/live", "/health/ready":
		g.mu.Lock()
		st := g.state.String()
		g.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = fmt.Fprintf(w, `{"status":"ok","gate":%q}`, st)
		}
		return

	case "/umbrel-icon.svg":
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Cache-Control", "public, max-age=3600")
		http.ServeFile(w, r, g.cfg.IconPath)
		return

	case "/_gate/status":
		g.mu.Lock()
		st := g.state.String()
		inFlight := g.inFlight
		idleSec := int64(time.Since(g.lastActivity).Seconds())
		g.mu.Unlock()
		var ms runtime.MemStats
		runtime.ReadMemStats(&ms)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"state":              st,
			"inFlight":           inFlight,
			"idleSeconds":        idleSec,
			"idleTimeoutSeconds": int64(g.cfg.IdleTimeout.Seconds()),
			"cacheHits":          g.cacheHits.Load(),
			"cacheMisses":        g.cacheMisses.Load(),
			"wakes":              g.wakes.Load(),
			"lastWakeMs":         g.lastWakeMs.Load(),
			"gateHeapAllocBytes": ms.HeapAlloc,
			"gateSysBytes":       ms.Sys,
		})
		return
	}

	// 2. Fast CORS preflight for Stremio addon routes without waking Node
	if r.Method == http.MethodOptions && (strings.HasSuffix(r.URL.Path, "/manifest.json") || strings.Contains(r.URL.Path, "/catalog/") || strings.Contains(r.URL.Path, "/meta/")) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "*")
		w.Header().Set("Access-Control-Max-Age", "86400")
		w.WriteHeader(http.StatusNoContent)
		return
	}

	// 3. Disk HTTP cache lookup for Stremio addon GET routes
	ttl, cacheable := g.cacheTTLForRequest(r)
	if cacheable && g.tryServeCache(w, r) {
		return
	}
	if cacheable {
		g.cacheMisses.Add(1)
	}

	// 4. Wake backend on demand
	if err := g.acquireBackend(r.Context()); err != nil {
		if errors.Is(err, context.Canceled) {
			return
		}
		http.Error(w, "AIOMetadata failed to wake: "+err.Error(), http.StatusServiceUnavailable)
		return
	}
	defer g.releaseBackend()

	// 5. If cacheable, fetch via backend client, store on disk, and serve
	if cacheable {
		g.fetchAndCache(w, r, ttl)
		return
	}

	// 6. Full reverse proxy (including WebSockets, streaming, /configure, /dashboard, /api, /subtitles)
	w.Header().Set("X-AIO-Gate", "PROXY")
	isMutation := r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch || r.Method == http.MethodDelete
	if isMutation && shouldInvalidateCache(r.URL.Path) {
		rec := &statusRecorder{
			ResponseWriter: w,
			onSuccess:      g.rotateCacheGen,
		}
		g.proxy.ServeHTTP(rec, r)
		return
	}
	g.proxy.ServeHTTP(w, r)
}

const maxCacheBytes = 4 * 1024 * 1024

func (g *gate) fetchAndCache(w http.ResponseWriter, r *http.Request, ttl time.Duration) {
	gen := g.cacheGen.Load()
	upstreamURL := "http://127.0.0.1:" + g.cfg.BackendPort + r.URL.RequestURI()
	upReq, err := http.NewRequestWithContext(r.Context(), http.MethodGet, upstreamURL, nil)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// Copy relevant request headers (request identity encoding from loopback so we store clean gzip)
	for k, vals := range r.Header {
		lk := strings.ToLower(k)
		if lk == "accept-encoding" || lk == "connection" || lk == "keep-alive" || lk == "te" || lk == "trailer" || lk == "transfer-encoding" || lk == "upgrade" {
			continue
		}
		for _, v := range vals {
			upReq.Header.Add(k, v)
		}
	}
	upReq.Host = r.Host
	upReq.Header.Set("Accept-Encoding", "identity")

	resp, err := g.httpClient.Do(upReq)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return
		}
		http.Error(w, "AIOMetadata backend error", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	// Read up to maxCacheBytes+1 so cacheable responses fit in memory and larger ones stream in full
	headBuf, err := io.ReadAll(io.LimitReader(resp.Body, maxCacheBytes+1))
	if err != nil {
		http.Error(w, "AIOMetadata read error", http.StatusBadGateway)
		return
	}
	oversized := len(headBuf) > maxCacheBytes

	if !oversized && resp.StatusCode == http.StatusOK && len(headBuf) > 0 && g.cacheGen.Load() == gen {
		if effTTL, ok := effectiveCacheTTL(r.URL.Path, resp.Header, ttl); ok {
			ch := cachedHeaders{
				ContentType:  resp.Header.Get("Content-Type"),
				CacheControl: append([]string(nil), resp.Header.Values("Cache-Control")...),
				CORSOrigin:   resp.Header.Get("Access-Control-Allow-Origin"),
				CORSHeaders:  resp.Header.Get("Access-Control-Allow-Headers"),
				ETag:         resp.Header.Get("ETag"),
			}
			g.writeCacheFile(gen, cacheKeyForRequest(r), effTTL, ch, headBuf)
		}
	}

	for k, vals := range resp.Header {
		lk := strings.ToLower(k)
		if lk == "content-length" || lk == "content-encoding" || lk == "transfer-encoding" || lk == "connection" {
			continue
		}
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.Header().Set("X-AIO-Gate", "MISS")
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(headBuf)
	if oversized {
		_, _ = io.Copy(w, resp.Body)
	}
}

func main() {
	// Keep Go runtime memory footprint tiny
	debug.SetGCPercent(20)
	debug.SetMemoryLimit(16 << 20)
	if os.Getenv("GOMAXPROCS") == "" {
		runtime.GOMAXPROCS(2)
	}

	cfg := loadConfig()
	_ = os.MkdirAll(cfg.CacheDir, 0o755)
	_ = os.MkdirAll(cfg.RedisDir, 0o755)

	g := newGate(cfg)
	g.restorePersistedRetryWake()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go g.idleLoop(ctx)
	go g.cacheGCLoop(ctx)

	srv := &http.Server{
		Addr:              ":" + cfg.ListenPort,
		Handler:           g,
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		sig := <-sigCh
		log.Printf("[aio-gate] Received %s, shutting down...", sig)
		cancel()
		// Keep HTTP drain + Node + Redis cleanup within Docker's 10s stop budget
		deadline := time.Now().Add(8 * time.Second)
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		defer shutCancel()
		_ = srv.Shutdown(shutCtx)
		g.shutdownBackend("container shutdown", deadline)
	}()

	log.Printf("[aio-gate] Listening on :%s (idle timeout: %s, cache: %v, backend node max-old-space: %sMB, redis maxmemory: %s)",
		cfg.ListenPort, cfg.IdleTimeout, cfg.CacheEnabled, cfg.NodeMaxOldSpaceMB, cfg.RedisMaxMemory)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("[aio-gate] listen error: %v", err)
	}
	<-shutdownDone
}
