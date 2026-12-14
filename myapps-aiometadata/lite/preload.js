'use strict';

// AIOMetadata Lite preload hooks:
// 1. Disk-backed binary search for imdb-ratings.bin (~4 KB RAM instead of ~10 MB)
// 2. SQLite-backed id-mappings (wiki/dins ~706k rows: ~1 MB RAM, ~2ms boot instead of ~45 MB, 4s)
// 3. Lazy initialization for tmdb-keyword-index and tmdb-network-index (0 MB at boot)
// 4. Local-cache-first boot for anime mappers (no blocking GitHub HEAD round-trips when cache is fresh)
// 5. Non-blocking deferral for fillerData, animeSchedule, flixpatrolIndex, and startup cacheCleanup
// 6. Post-boot GC sweep to release temporary startup parse allocations

const fs = require('fs');
const path = require('path');
const Module = require('module');

const DATA_DIR = path.join(process.cwd(), 'addon', 'data');
const IMDB_SNAPSHOT_PATH = path.join(DATA_DIR, 'imdb-ratings.bin');
const WIKI_SQLITE_PATH = path.join(DATA_DIR, 'wiki-mappings-lite.sqlite');
const BOOT_STARTED_AT = Date.now();
const LOCAL_CACHE_FRESH_MS = 24 * 60 * 60 * 1000;

const ANIME_ETAG_SOURCES = new Map([
  [
    'https://raw.githubusercontent.com/Fribb/anime-lists/refs/heads/master/anime-list-full.json',
    { file: path.join(DATA_DIR, 'anime-list-full.json.cache'), key: 'anime-list-etag' },
  ],
  [
    'https://raw.githubusercontent.com/nattadasu/animeApi/refs/heads/v3/database/animeapi.tsv',
    { file: path.join(DATA_DIR, 'animeapi.tsv.cache'), key: 'anime-api-etag' },
  ],
  [
    'https://github.com/rensetsu/db.trakt.extended-anitrakt/releases/download/latest/movies_ex.json',
    { file: path.join(DATA_DIR, 'trakt-anime-movies.json.cache'), key: 'trakt-anime-movies-etag' },
  ],
  [
    'https://raw.githubusercontent.com/TheBeastLT/stremio-kitsu-anime/master/static/data/imdb_mapping.json',
    { file: path.join(DATA_DIR, 'imdb_mapping.json.cache'), key: 'kitsu-to-imdb-etag' },
  ],
  [
    'https://raw.githubusercontent.com/Anime-Lists/anime-lists/refs/heads/master/anime-list-full.xml',
    { file: path.join(DATA_DIR, 'anime-list-full.xml.cache'), key: 'anime-list-xml-etag' },
  ],
]);

function isFileFresh(filePath, maxAgeMs = LOCAL_CACHE_FRESH_MS) {
  try {
    const st = fs.statSync(filePath);
    return st.size > 0 && Date.now() - st.mtimeMs < maxAgeMs;
  } catch {
    return false;
  }
}

// ---------- 1. Disk-backed IMDb Ratings Table ----------
class DiskRatingsTable {
  constructor(fd, count, etag, idsOffset, votesOffset, ratingsOffset) {
    this.fd = fd;
    this.size = count;
    this.etag = etag;
    this.idsOffset = idsOffset;
    this.votesOffset = votesOffset;
    this.ratingsOffset = ratingsOffset;
    this.stride = 1024;
    this.blockCount = Math.ceil(count / this.stride);
    this.coarseIds = new Uint32Array(this.blockCount);
    this.buf4 = Buffer.allocUnsafe(4);
    this.buf1 = Buffer.allocUnsafe(1);
    this.blockBuf = Buffer.allocUnsafe(this.stride * 4);

    for (let b = 0; b < this.blockCount; b++) {
      const idx = b * this.stride;
      fs.readSync(this.fd, this.buf4, 0, 4, this.idsOffset + idx * 4);
      this.coarseIds[b] = this.buf4.readUInt32LE(0);
    }
  }

  static open(filePath) {
    let fd;
    try {
      fd = fs.openSync(filePath, 'r');
    } catch {
      return null;
    }
    try {
      const st = fs.fstatSync(fd);
      if (st.size < 16) {
        fs.closeSync(fd);
        return null;
      }
      const header = Buffer.allocUnsafe(16);
      fs.readSync(fd, header, 0, 16, 0);
      if (header.toString('latin1', 0, 4) !== 'IMDR' || header.readUInt32LE(4) !== 1) {
        fs.closeSync(fd);
        return null;
      }
      const count = header.readUInt32LE(8);
      const etagLength = header.readUInt32LE(12);
      const idsOffset = (16 + etagLength + 3) & ~3;
      const votesOffset = idsOffset + count * 4;
      const ratingsOffset = votesOffset + count * 4;
      if (st.size !== ratingsOffset + count) {
        fs.closeSync(fd);
        return null;
      }
      let etag = null;
      if (etagLength > 0) {
        const etagBuf = Buffer.allocUnsafe(etagLength);
        fs.readSync(fd, etagBuf, 0, etagLength, 16);
        etag = etagBuf.toString('utf8');
      }
      return new DiskRatingsTable(fd, count, etag, idsOffset, votesOffset, ratingsOffset);
    } catch {
      try { fs.closeSync(fd); } catch {}
      return null;
    }
  }

  get(imdbId) {
    if (typeof imdbId !== 'string') return null;
    const match = /^tt(\d+)$/.exec(imdbId);
    if (!match) return null;
    const id = Number(match[1]);
    if (id > 0xffffffff || this.size === 0) return null;

    // Coarse binary search in RAM (4 KB array)
    let blo = 0;
    let bhi = this.blockCount - 1;
    let block = -1;
    while (blo <= bhi) {
      const mid = (blo + bhi) >>> 1;
      const val = this.coarseIds[mid];
      if (val === id) {
        block = mid;
        break;
      }
      if (val < id) {
        block = mid;
        blo = mid + 1;
      } else {
        bhi = mid - 1;
      }
    }
    if (block < 0) return null;

    const startIdx = block * this.stride;
    const len = Math.min(this.stride, this.size - startIdx);
    const bytesRead = fs.readSync(this.fd, this.blockBuf, 0, len * 4, this.idsOffset + startIdx * 4);
    if (bytesRead < len * 4) return null;

    let lo = 0;
    let hi = len - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const val = this.blockBuf.readUInt32LE(mid * 4);
      if (val === id) {
        const absIdx = startIdx + mid;
        fs.readSync(this.fd, this.buf4, 0, 4, this.votesOffset + absIdx * 4);
        fs.readSync(this.fd, this.buf1, 0, 1, this.ratingsOffset + absIdx);
        return { rating: this.buf1[0] / 10, votes: this.buf4.readUInt32LE(0) };
      }
      if (val < id) lo = mid + 1;
      else hi = mid - 1;
    }
    return null;
  }

  close() {
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch {}
      this.fd = null;
    }
  }
}

function wrapImdbRatings(orig) {
  const { request } = require('undici');
  const IMDB_RATINGS_URL = 'https://datasets.imdbws.com/title.ratings.tsv.gz';
  let diskTable = null;
  let totalRequests = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let refreshTimer = null;
  let refreshInFlight = null;
  const updateIntervalHours = parseInt(process.env.IMDB_RATINGS_UPDATE_INTERVAL_HOURS || '24', 10);
  const updateIntervalMs = (Number.isFinite(updateIntervalHours) && updateIntervalHours > 0 ? updateIntervalHours : 24) * 60 * 60 * 1000;

  function reopenDisk() {
    const opened = DiskRatingsTable.open(IMDB_SNAPSHOT_PATH);
    if (opened) {
      if (diskTable) diskTable.close();
      diskTable = opened;
      return true;
    }
    return false;
  }

  function isSnapshotStale() {
    try {
      return Date.now() - fs.statSync(IMDB_SNAPSHOT_PATH).mtimeMs >= updateIntervalMs;
    } catch {
      return true;
    }
  }

  function checkAndRefreshInBackground() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      try {
        if (diskTable && diskTable.etag) {
          const head = await request(IMDB_RATINGS_URL, { method: 'HEAD' });
          await head.body.dump();
          if (head.statusCode === 200 && head.headers.etag === diskTable.etag) {
            const now = new Date();
            try { fs.utimesSync(IMDB_SNAPSHOT_PATH, now, now); } catch {}
            return;
          }
        }
        await orig.forceUpdateImdbRatings();
        reopenDisk();
      } catch {
        // Keep serving the existing disk snapshot on transient network errors
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  }

  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setInterval(() => {
      if (isSnapshotStale()) void checkAndRefreshInBackground();
    }, updateIntervalMs);
    refreshTimer.unref?.();
  }

  async function initializeRatings() {
    if (reopenDisk()) {
      scheduleRefresh();
      if (isSnapshotStale()) {
        void checkAndRefreshInBackground();
      }
      return;
    }
    await orig.initializeRatings();
    reopenDisk();
    scheduleRefresh();
  }

  async function getImdbRating(imdbId) {
    if (!imdbId) return null;
    if (!diskTable) reopenDisk();
    if (!diskTable) return orig.getImdbRating(imdbId);
    totalRequests++;
    const rating = diskTable.get(imdbId);
    if (rating) cacheHits++;
    else cacheMisses++;
    return rating;
  }

  async function getImdbRatingStrings(imdbIds) {
    const found = new Map();
    for (const id of new Set((imdbIds || []).filter(Boolean))) {
      const r = await getImdbRating(id);
      if (r) found.set(id, String(r.rating));
    }
    return found;
  }

  async function getImdbRatingString(imdbId) {
    const r = await getImdbRating(imdbId);
    return r ? String(r.rating) : undefined;
  }

  function getRatingsStats() {
    if (!diskTable) return orig.getRatingsStats();
    const hitPct = totalRequests > 0 ? parseFloat(((cacheHits / totalRequests) * 100).toFixed(1)) : 0;
    const missPct = totalRequests > 0 ? parseFloat(((cacheMisses / totalRequests) * 100).toFixed(1)) : 0;
    return {
      totalRequests,
      datasetHits: cacheHits,
      datasetPercentage: hitPct,
      datasetMisses: cacheMisses,
      missPercentage: missPct,
      ratingsLoaded: diskTable.size,
    };
  }

  async function forceUpdateImdbRatings() {
    const res = await orig.forceUpdateImdbRatings();
    reopenDisk();
    return res;
  }

  function getImdbRatingsStatsForDashboard() {
    if (!diskTable) return orig.getImdbRatingsStatsForDashboard();
    return {
      count: diskTable.size,
      initialized: true,
      updateIntervalHours,
    };
  }

  return {
    getImdbRating,
    getImdbRatingStrings,
    getImdbRatingString,
    initializeRatings,
    getRatingsStats,
    forceUpdateImdbRatings,
    getImdbRatingsStatsForDashboard,
  };
}

// ---------- 2. SQLite-backed Wiki/Dins ID Mappings ----------
function formatImdb(id) {
  return `tt${String(id).padStart(7, '0')}`;
}

function encodeImdb(value) {
  const str = String(value || '');
  if (!str.startsWith('tt')) return 0;
  const digits = str.slice(2);
  if (!/^\d+$/.test(digits)) return 0;
  const id = Number(digits);
  if (id === 0 || id > 0xffffffff) return 0;
  if (formatImdb(id) !== str) return 0;
  return id;
}

function encodeNumeric(value, isTvmaze = false) {
  let str = String(value || '');
  if (isTvmaze) str = str.split('/', 1)[0];
  const n = parseInt(str, 10);
  return n > 0 && n <= 0xffffffff ? n : 0;
}

function computeCsvSignature(sources) {
  const parts = [];
  for (const key of ['dinsSeries', 'wikiSeries', 'dinsMovies', 'wikiMovies']) {
    const p = sources[key].cachePath;
    try {
      const st = fs.statSync(p);
      parts.push(`${key}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch {
      return null;
    }
  }
  return parts.join('|');
}

function buildSqliteFromSources(Database, sources, indexMod) {
  const parseSrc = (src) => {
    const csv = fs.readFileSync(src.cachePath, 'utf8');
    return indexMod.parseMappingCsv(csv);
  };

  const tmpPath = `${WIKI_SQLITE_PATH}.tmp.${process.pid}`;
  try { fs.unlinkSync(tmpPath); } catch {}
  const db = new Database(tmpPath);
  db.pragma('journal_mode = OFF');
  db.pragma('synchronous = OFF');
  db.pragma('temp_store = MEMORY');
  db.pragma('page_size = 4096');

  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE series (
      imdb INTEGER NOT NULL,
      tmdb INTEGER NOT NULL,
      tvdb INTEGER NOT NULL,
      tvmaze INTEGER NOT NULL
    );
    CREATE TABLE movie (
      imdb INTEGER NOT NULL,
      tmdb INTEGER NOT NULL,
      tvdb INTEGER NOT NULL
    );
  `);

  let seriesStats, seriesMappingStats;
  {
    const seriesIdx = indexMod.buildIndex(
      parseSrc(sources.dinsSeries),
      parseSrc(sources.wikiSeries),
      true,
      ['tvdbId', 'tvmazeId']
    );
    const insSeries = db.prepare('INSERT INTO series (imdb, tmdb, tvdb, tvmaze) VALUES (?, ?, ?, ?)');
    const writeSeries = db.transaction(() => {
      for (let i = 0; i < seriesIdx.count; i++) {
        insSeries.run(seriesIdx.imdbId[i], seriesIdx.tmdbId[i], seriesIdx.tvdbId[i], seriesIdx.tvmazeId ? seriesIdx.tvmazeId[i] : 0);
      }
    });
    writeSeries();
    seriesStats = seriesIdx.stats;
    seriesMappingStats = {
      imdb: seriesIdx.byId.imdbId.ids.length,
      tvdb: seriesIdx.byId.tvdbId.ids.length,
      tmdb: seriesIdx.byId.tmdbId.ids.length,
      tvmaze: seriesIdx.byId.tvmazeId.ids.length,
    };
  }
  if (typeof global.gc === 'function') global.gc();

  let movieStats, movieMappingStats;
  {
    const movieIdx = indexMod.buildIndex(
      parseSrc(sources.dinsMovies),
      parseSrc(sources.wikiMovies),
      false,
      []
    );
    const insMovie = db.prepare('INSERT INTO movie (imdb, tmdb, tvdb) VALUES (?, ?, ?)');
    const writeMovie = db.transaction(() => {
      for (let i = 0; i < movieIdx.count; i++) {
        insMovie.run(movieIdx.imdbId[i], movieIdx.tmdbId[i], movieIdx.tvdbId[i]);
      }
    });
    writeMovie();
    movieStats = movieIdx.stats;
    movieMappingStats = {
      imdb: movieIdx.byId.imdbId.ids.length,
      tvdb: movieIdx.byId.tvdbId.ids.length,
      tmdb: movieIdx.byId.tmdbId.ids.length,
    };
  }
  if (typeof global.gc === 'function') global.gc();

  db.exec(`
    CREATE INDEX idx_series_imdb ON series(imdb) WHERE imdb > 0;
    CREATE INDEX idx_series_tmdb ON series(tmdb) WHERE tmdb > 0;
    CREATE INDEX idx_series_tvdb ON series(tvdb) WHERE tvdb > 0;
    CREATE INDEX idx_series_tvmaze ON series(tvmaze) WHERE tvmaze > 0;
    CREATE INDEX idx_movie_imdb ON movie(imdb) WHERE imdb > 0;
    CREATE INDEX idx_movie_tmdb ON movie(tmdb) WHERE tmdb > 0;
    CREATE INDEX idx_movie_tvdb ON movie(tvdb) WHERE tvdb > 0;
  `);

  const sig = computeCsvSignature(sources) || '';
  const stats = {
    seriesCount: seriesStats.totalRows,
    moviesCount: movieStats.totalRows,
    dinsCount: seriesStats.primaryRows + movieStats.primaryRows,
    backfilledCount: seriesStats.backfilledRows + movieStats.backfilledRows,
    filledFields:
      seriesStats.filled.imdbId + seriesStats.filled.tmdbId +
      seriesStats.filled.tvdbId + seriesStats.filled.tvmazeId +
      movieStats.filled.imdbId + movieStats.filled.tmdbId +
      movieStats.filled.tvdbId + movieStats.filled.tvmazeId,
    conflictsSkipped: seriesStats.conflicts + movieStats.conflicts,
    mappingStats: {
      series: seriesMappingStats,
      movies: movieMappingStats,
    },
  };

  const insMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
  insMeta.run('signature', sig);
  insMeta.run('stats', JSON.stringify(stats));
  db.close();

  fs.renameSync(tmpPath, WIKI_SQLITE_PATH);
  if (typeof global.gc === 'function') {
    global.gc();
  }
}

function wrapIdMappings(orig, serverDir) {
  const Database = require('better-sqlite3');
  const { SOURCES, downloadCsv } = require(path.join(serverDir, 'lib', 'mapping-sources.js'));
  const indexMod = require(path.join(serverDir, 'lib', 'id-mapping-index.js'));
  const redis = require(path.join(serverDir, 'lib', 'redisClient.js'));
  const updateIntervalHours = parseInt(process.env.WIKI_MAPPER_UPDATE_INTERVAL_HOURS || '24', 10);
  const updateIntervalMs = (Number.isFinite(updateIntervalHours) && updateIntervalHours > 0 ? updateIntervalHours : 24) * 60 * 60 * 1000;
  const allSources = [SOURCES.dinsSeries, SOURCES.wikiSeries, SOURCES.dinsMovies, SOURCES.wikiMovies];

  let db = null;
  let stmts = null;
  let cachedStats = null;
  let refreshTimer = null;
  let refreshInFlight = null;

  function closeDb() {
    if (db) {
      try { db.close(); } catch {}
      db = null;
      stmts = null;
    }
  }

  function tryOpenExisting(expectedSig) {
    if (!fs.existsSync(WIKI_SQLITE_PATH)) return false;
    let candidate;
    try {
      candidate = new Database(WIKI_SQLITE_PATH, { readonly: true });
      candidate.pragma('cache_size = -1024');
      candidate.pragma('mmap_size = 0');
      const sigRow = candidate.prepare('SELECT value FROM meta WHERE key = ?').get('signature');
      const statsRow = candidate.prepare('SELECT value FROM meta WHERE key = ?').get('stats');
      if (!sigRow || !statsRow || (expectedSig && sigRow.value !== expectedSig)) {
        candidate.close();
        return false;
      }
      closeDb();
      db = candidate;
      cachedStats = JSON.parse(statsRow.value);
      stmts = {
        seriesImdb: db.prepare('SELECT imdb, tmdb, tvdb, tvmaze FROM series WHERE imdb = ? AND imdb > 0 LIMIT 1'),
        seriesTmdb: db.prepare('SELECT imdb, tmdb, tvdb, tvmaze FROM series WHERE tmdb = ? AND tmdb > 0 LIMIT 1'),
        seriesTvdb: db.prepare('SELECT imdb, tmdb, tvdb, tvmaze FROM series WHERE tvdb = ? AND tvdb > 0 LIMIT 1'),
        seriesTvmaze: db.prepare('SELECT imdb, tmdb, tvdb, tvmaze FROM series WHERE tvmaze = ? AND tvmaze > 0 LIMIT 1'),
        movieImdb: db.prepare('SELECT imdb, tmdb, tvdb FROM movie WHERE imdb = ? AND imdb > 0 LIMIT 1'),
        movieTmdb: db.prepare('SELECT imdb, tmdb, tvdb FROM movie WHERE tmdb = ? AND tmdb > 0 LIMIT 1'),
        movieTvdb: db.prepare('SELECT imdb, tmdb, tvdb FROM movie WHERE tvdb = ? AND tvdb > 0 LIMIT 1'),
      };
      return true;
    } catch {
      try { candidate && candidate.close(); } catch {}
      return false;
    }
  }

  function formatRow(row, isSeries) {
    if (!row) return undefined;
    const out = {
      imdbId: row.imdb ? formatImdb(row.imdb) : '',
      tmdbId: row.tmdb ? String(row.tmdb) : '',
      tvdbId: row.tvdb ? String(row.tvdb) : '',
    };
    if (isSeries) {
      out.tvmazeId = row.tvmaze ? String(row.tvmaze) : '';
    }
    return out;
  }

  function areCsvsStale() {
    for (const src of allSources) {
      try {
        if (Date.now() - fs.statSync(src.cachePath).mtimeMs >= updateIntervalMs) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  async function clearSourceEtags() {
    if (!redis || redis.status !== 'ready') return;
    try {
      await redis.del(...allSources.map((s) => s.etagKey));
    } catch {}
  }

  async function ensureCsvFilesPresent(forceDownload = false) {
    for (const src of allSources) {
      if (forceDownload || !fs.existsSync(src.cachePath)) {
        await downloadCsv(src, (csv) => indexMod.parseMappingCsv(csv), false);
      }
    }
  }

  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setInterval(() => {
      if (areCsvsStale()) void refreshChangedMappings().catch(() => {});
    }, updateIntervalMs);
    refreshTimer.unref?.();
  }

  async function initializeMappings() {
    if (db) return;
    let sig = computeCsvSignature(SOURCES);
    if (!sig || !tryOpenExisting(sig)) {
      await ensureCsvFilesPresent(false);
      sig = computeCsvSignature(SOURCES);
      if (!sig || !tryOpenExisting(sig)) {
        buildSqliteFromSources(Database, SOURCES, indexMod);
        if (!tryOpenExisting(null)) {
          throw new Error('Failed to open wiki-mappings-lite.sqlite after build');
        }
      }
    }
    scheduleRefresh();
    if (areCsvsStale()) {
      void refreshChangedMappings().catch(() => {});
    }
  }

  async function refreshChangedMappings() {
    await initializeMappings();
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      try {
        let changed = false;
        const now = new Date();
        for (const src of allSources) {
          const res = await downloadCsv(src, (csv) => indexMod.parseMappingCsv(csv), true);
          if (res !== null) {
            changed = true;
          } else {
            try { fs.utimesSync(src.cachePath, now, now); } catch {}
          }
        }
        if (changed) {
          buildSqliteFromSources(Database, SOURCES, indexMod);
          tryOpenExisting(null);
        } else if (db) {
          // Re-sync signature metadata after touching unchanged CSV mtimes
          const sig = computeCsvSignature(SOURCES);
          if (sig) {
            try {
              const rw = new Database(WIKI_SQLITE_PATH);
              rw.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('signature', sig);
              rw.close();
            } catch {}
          }
        }
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  }

  async function forceUpdateIdMappings() {
    try {
      await clearSourceEtags();
      await ensureCsvFilesPresent(true);
      buildSqliteFromSources(Database, SOURCES, indexMod);
      tryOpenExisting(null);
      scheduleRefresh();
      const { seriesCount, moviesCount } = getIdMappingsStats();
      return {
        success: true,
        message: `Updated successfully (${seriesCount.toLocaleString()} series, ${moviesCount.toLocaleString()} movies)`,
        seriesCount,
        moviesCount,
      };
    } catch (error) {
      await clearSourceEtags();
      const { seriesCount, moviesCount } = getIdMappingsStats();
      return {
        success: false,
        message: `Force update failed: ${error.message}`,
        seriesCount,
        moviesCount,
      };
    }
  }

  function ensureReady() {
    if (!db) {
      // Fallback: try opening existing sqlite lazily if called before initializeMappings
      if (!tryOpenExisting(null)) {
        throw new Error('ID mappings not initialized. Ensure initializeMappings() is called at server startup.');
      }
    }
  }

  function getByImdbId(imdbId, type = 'series') {
    ensureReady();
    const id = encodeImdb(imdbId);
    if (!id) return undefined;
    const isSeries = type === 'series';
    const row = (isSeries ? stmts.seriesImdb : stmts.movieImdb).get(id);
    return formatRow(row, isSeries);
  }

  function getByTmdbId(tmdbId, type = 'series') {
    ensureReady();
    const id = encodeNumeric(tmdbId, false);
    if (!id) return undefined;
    const isSeries = type === 'series';
    const row = (isSeries ? stmts.seriesTmdb : stmts.movieTmdb).get(id);
    return formatRow(row, isSeries);
  }

  function getByTvdbId(tvdbId, type = 'series') {
    ensureReady();
    const id = encodeNumeric(tvdbId, false);
    if (!id) return undefined;
    const isSeries = type === 'series';
    const row = (isSeries ? stmts.seriesTvdb : stmts.movieTvdb).get(id);
    return formatRow(row, isSeries);
  }

  function getSeriesByTvmaze(tvmazeId) {
    ensureReady();
    const id = encodeNumeric(tvmazeId, true);
    if (!id) return undefined;
    return formatRow(stmts.seriesTvmaze.get(id), true);
  }

  const getSeriesByImdb = (id) => getByImdbId(id, 'series');
  const getSeriesByTmdb = (id) => getByTmdbId(id, 'series');
  const getSeriesByTvdb = (id) => getByTvdbId(id, 'series');
  const getMovieByImdb = (id) => getByImdbId(id, 'movie');
  const getMovieByTmdb = (id) => getByTmdbId(id, 'movie');
  const getMovieByTvdb = (id) => getByTvdbId(id, 'movie');

  function getByParsedId(parsed, type) {
    if (!parsed?.base) return undefined;
    const id = parsed.idType === 'imdb' ? parsed.base : String(parsed.base).split(':')[1];
    switch (parsed.idType) {
      case 'imdb': return getByImdbId(id, type);
      case 'tmdb': return getByTmdbId(id, type);
      case 'tvdb': return getByTvdbId(id, type);
      case 'tvmaze': return getSeriesByTvmaze(id);
      default: return undefined;
    }
  }

  const mappingsReady = () => db !== null;

  function getMappingStats() {
    ensureReady();
    return cachedStats.mappingStats;
  }

  function getIdMappingsStats() {
    if (!cachedStats) {
      return {
        seriesCount: 0,
        moviesCount: 0,
        totalCount: 0,
        dinsCount: 0,
        backfilledCount: 0,
        filledFields: 0,
        conflictsSkipped: 0,
        initialized: false,
        updateIntervalHours,
      };
    }
    return {
      seriesCount: cachedStats.seriesCount,
      moviesCount: cachedStats.moviesCount,
      totalCount: cachedStats.seriesCount + cachedStats.moviesCount,
      dinsCount: cachedStats.dinsCount,
      backfilledCount: cachedStats.backfilledCount,
      filledFields: cachedStats.filledFields,
      conflictsSkipped: cachedStats.conflictsSkipped,
      initialized: db !== null,
      updateIntervalHours,
    };
  }

  const mappings = {
    getByTvdbId,
    getByTmdbId,
    getByImdbId,
    getSeriesByImdb,
    getMovieByImdb,
    getSeriesByTmdb,
    getMovieByTmdb,
    getSeriesByTvdb,
    getMovieByTvdb,
    getSeriesByTvmaze,
    getStats: getMappingStats,
  };

  return {
    mappingsReady,
    mappings,
    initializeMappings,
    refreshChangedMappings,
    getSeriesByImdb,
    getMovieByImdb,
    getSeriesByTmdb,
    getMovieByTmdb,
    getSeriesByTvdb,
    getMovieByTvdb,
    getSeriesByTvmaze,
    getByTvdbId,
    getByTmdbId,
    getByImdbId,
    getByParsedId,
    getMappingStats,
    forceUpdateIdMappings,
    getIdMappingsStats,
  };
}

// ---------- 3. Module._load Interception ----------
const origLoad = Module._load;
const wrappedCache = new Map();
let bootDeferred = new Set();

function resolveFull(request, parent) {
  try {
    return Module._resolveFilename(request, parent, false);
  } catch {
    return null;
  }
}

async function seedLocalAnimeEtags(redis) {
  if (!redis || redis.status !== 'ready') return;
  for (const [, src] of ANIME_ETAG_SOURCES) {
    if (!isFileFresh(src.file)) continue;
    try {
      const existing = await redis.get(src.key);
      if (!existing) {
        const size = fs.statSync(src.file).size;
        await redis.set(src.key, `"lite-local-${size}"`);
      }
    } catch {}
  }
}

Module._load = function patchedLoad(request, parent, isMain) {
  const filename = resolveFull(request, parent);
  if (!filename) return origLoad.apply(this, arguments);

  if (wrappedCache.has(filename)) {
    return wrappedCache.get(filename);
  }

  const result = origLoad.apply(this, arguments);

  // Seed missing ETags before anime mappers check them, so fresh Redis still uses fresh local disk caches
  if (filename.endsWith('/dist/server/lib/id-mapper.js') && result && typeof result.initializeMapper === 'function') {
    const origInit = result.initializeMapper;
    result.initializeMapper = async function fastInitMapper() {
      try {
        const redis = origLoad(path.join(path.dirname(filename), 'redisClient.js'), parent, false);
        await seedLocalAnimeEtags(redis);
      } catch {}
      return origInit.apply(this, arguments);
    };
    wrappedCache.set(filename, result);
    return result;
  }

  if (filename.endsWith('/dist/server/lib/anime-list-mapper.js') && result && typeof result.initializeAnimeListMapper === 'function') {
    const origInit = result.initializeAnimeListMapper;
    result.initializeAnimeListMapper = async function fastInitAnimeList() {
      try {
        const redis = origLoad(path.join(path.dirname(filename), 'redisClient.js'), parent, false);
        await seedLocalAnimeEtags(redis);
      } catch {}
      return origInit.apply(this, arguments);
    };
    wrappedCache.set(filename, result);
    return result;
  }

  // Local-cache-first fast path for anime mapper HEAD ETag checks during boot
  if (filename.endsWith('/dist/server/utils/httpClient.js') && result && typeof result.httpHead === 'function') {
    const origHead = result.httpHead;
    result.httpHead = async function fastBootHead(url, ...rest) {
      const src = ANIME_ETAG_SOURCES.get(url);
      if (src && Date.now() - BOOT_STARTED_AT < 30_000 && isFileFresh(src.file)) {
        try {
          const redis = origLoad(path.join(path.dirname(filename), '..', 'lib', 'redisClient.js'), parent, false);
          if (redis && redis.status === 'ready') {
            let etag = await redis.get(src.key);
            if (!etag) {
              etag = `"lite-local-${fs.statSync(src.file).size}"`;
              await redis.set(src.key, etag);
            }
            return { headers: { etag } };
          }
        } catch {}
      }
      return origHead.call(this, url, ...rest);
    };
    wrappedCache.set(filename, result);
    return result;
  }

  if (filename.endsWith('/node_modules/axios/dist/node/axios.cjs') && result && typeof result.head === 'function') {
    const origAxiosHead = result.head;
    result.head = async function fastBootAxiosHead(url, ...rest) {
      const src = ANIME_ETAG_SOURCES.get(url);
      if (src && Date.now() - BOOT_STARTED_AT < 30_000 && isFileFresh(src.file)) {
        try {
          const redis = origLoad('/app/dist/server/lib/redisClient.js', parent, false);
          if (redis && redis.status === 'ready') {
            let etag = await redis.get(src.key);
            if (!etag) {
              etag = `"lite-local-${fs.statSync(src.file).size}"`;
              await redis.set(src.key, etag);
            }
            return { headers: { etag } };
          }
        } catch {}
      }
      return origAxiosHead.call(this, url, ...rest);
    };
    wrappedCache.set(filename, result);
    return result;
  }

  // Disk-backed IMDb ratings
  if (filename.endsWith('/dist/server/lib/imdbRatings.js')) {
    const wrapped = wrapImdbRatings(result);
    wrappedCache.set(filename, wrapped);
    return wrapped;
  }

  // SQLite-backed Wikidata/Dins ID mappings
  if (filename.endsWith('/dist/server/lib/id-mappings.js')) {
    const serverDir = path.resolve(path.dirname(filename), '..');
    const wrapped = wrapIdMappings(result, serverDir);
    wrappedCache.set(filename, wrapped);
    return wrapped;
  }

  // Lazy-load TMDB keyword & network indexes (already auto-init on first query)
  if (filename.endsWith('/dist/server/lib/tmdb-keyword-index.js')) {
    const origInit = result.initializeTmdbKeywordIndex;
    let skippedBoot = false;
    result.initializeTmdbKeywordIndex = async function lazyInit() {
      if (!skippedBoot) {
        skippedBoot = true;
        return;
      }
      return origInit.apply(this, arguments);
    };
    wrappedCache.set(filename, result);
    return result;
  }

  if (filename.endsWith('/dist/server/lib/tmdb-network-index.js')) {
    const origInit = result.initializeTmdbNetworkIndex;
    let skippedBoot = false;
    result.initializeTmdbNetworkIndex = async function lazyInit() {
      if (!skippedBoot) {
        skippedBoot = true;
        return;
      }
      return origInit.apply(this, arguments);
    };
    wrappedCache.set(filename, result);
    return result;
  }

  // Expose loopback-only sleep-check endpoint for aio-gate (checks pending tracker_outbox retries)
  if (filename.endsWith('/dist/server/index.js') && result && result.addon && typeof result.addon.listen === 'function') {
    const http = require('http');
    const Database = require('better-sqlite3');
    const dbPath = path.join(DATA_DIR, 'db.sqlite');
    result.addon.listen = function patchedListen(...args) {
      const srv = http.createServer((req, res) => {
        if (req.url === '/_lite/sleep-check' && req.method === 'GET') {
          let db;
          try {
            db = new Database(dbPath, { readonly: true });
            const row = db.prepare('SELECT COUNT(*) AS count, MIN(next_at) AS nextAt FROM tracker_outbox WHERE expires_at > ?').get(Date.now());
            const body = JSON.stringify({ pending: row?.count || 0, nextAtMs: row?.nextAt ?? null });
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
            res.end(body);
          } catch (err) {
            const body = JSON.stringify({ error: err?.message || 'tracker_outbox unreadable' });
            res.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
            res.end(body);
          } finally {
            try { db && db.close(); } catch {}
          }
          return;
        }
        return result.addon(req, res);
      });
      return srv.listen(...args);
    };
    wrappedCache.set(filename, result);
    return result;
  }

  // Non-blocking background deferral for non-essential startup tasks
  if (filename.endsWith('/dist/server/utils/flixpatrolUtils.js') && typeof result.initializeFlixPatrolAvailability === 'function') {
    const origInit = result.initializeFlixPatrolAvailability;
    result.initializeFlixPatrolAvailability = async function deferredFlix() {
      if (!bootDeferred.has('flixpatrol')) {
        bootDeferred.add('flixpatrol');
        setTimeout(() => { origInit().catch(() => {}); }, 20_000).unref();
        return;
      }
      return origInit.apply(this, arguments);
    };
    wrappedCache.set(filename, result);
    return result;
  }

  if (filename.endsWith('/dist/server/cache-cleanup.js') && typeof result.runCacheCleanup === 'function') {
    const origCleanup = result.runCacheCleanup;
    result.runCacheCleanup = async function deferredCleanup() {
      if (!bootDeferred.has('cacheCleanup')) {
        bootDeferred.add('cacheCleanup');
        return;
      }
      return origCleanup.apply(this, arguments);
    };
    wrappedCache.set(filename, result);
    return result;
  }

  return result;
};

// Trigger GC shortly after startup to release temporary JSON/XML parse arenas
if (typeof global.gc === 'function') {
  setTimeout(() => {
    try { global.gc(); global.gc(); } catch {}
  }, 4_000).unref();
}
