/**
 * Integration tests for MygramDB client against a real server
 *
 * The suite is opt-in: it runs only with MYGRAM_E2E=1 (or MYGRAM_E2E_SEEDED=1,
 * which tests/docker/run-e2e.sh sets for the server it starts). Without the gate
 * every test is skipped before any connection is attempted. Once the gate is
 * open, MYGRAM_PORT must name the server under test; there is no default port.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MygramClient } from '../src/client';
import { createMygramClient, getClientType, isNativeAvailable } from '../src/client-factory';
import { ErrorCode, isAuthRequiredErrorCode } from '../src/error-codes';
import { PoolOverloadError, ProtocolError, ServerError } from '../src/errors';
import type { NativeMygramClient } from '../src/native-client';
import { MygramPool } from '../src/pool';
import { convertSearchExpression, simplifySearchExpression } from '../src/search-expression';
import type { ClientConfig } from '../src/types';

const TEST_HOST = process.env.MYGRAM_HOST || '127.0.0.1';

/**
 * Set to `1` by tests/docker/run-e2e.sh, which boots a server seeded with the
 * fixed dataset in tests/docker/mysql-init. Only then can we assert exact
 * result sets; against an arbitrary developer server these are skipped.
 */
const SEEDED = process.env.MYGRAM_E2E_SEEDED === '1';

/**
 * The suite sends administrative and state-changing commands, so it never runs
 * against whatever happens to listen; the docker harness opens the gate itself.
 */
const E2E_ENABLED = SEEDED || process.env.MYGRAM_E2E === '1';

/** Port of the server under test; required once the gate is open. */
const TEST_PORT = Number.parseInt(process.env.MYGRAM_PORT ?? '', 10);
if (E2E_ENABLED && !(TEST_PORT > 0)) {
  throw new Error('MYGRAM_PORT must name the TCP port of the server under test; there is no default');
}

/**
 * Administrative token, exported by tests/docker/run-e2e.sh only when the server
 * it booted actually understands `AUTH` (v1.10+). A server that predates the
 * command rejects it, so the token has to stay unset there — the suite's
 * administrative calls (`CACHE STATS`, `DUMP STATUS`, `OPTIMIZE`, `SET`,
 * `SHOW VARIABLES`, the `SYNC` family) are ungated on those versions.
 */
const ADMIN_TOKEN = process.env.MYGRAM_ADMIN_TOKEN || undefined;

/**
 * Build the connection config every client and pool in this suite is created
 * from, so the token is threaded through one place.
 *
 * @param {number} timeout - Request timeout in milliseconds
 * @returns {ClientConfig} Connection config for the server under test
 */
function connectionConfig(timeout: number): ClientConfig {
  return { host: TEST_HOST, port: TEST_PORT, timeout, adminToken: ADMIN_TOKEN };
}

/**
 * Run `body` against a freshly connected client and always disconnect it.
 *
 * Used by the version-gated blocks instead of a beforeEach/afterEach pair, so
 * each of them stays hook-free and the connection lifetime is visible in the
 * test that owns it.
 *
 * @param {(client: MygramClient) => Promise<void>} body - Assertions to run
 * @returns {Promise<void>} Resolves once the client has been disconnected
 */
async function withConnectedClient(body: (client: MygramClient) => Promise<void>): Promise<void> {
  const client = new MygramClient(connectionConfig(5000));
  await client.connect();
  try {
    await body(client);
  } finally {
    client.disconnect();
  }
}

/**
 * Same as {@link withConnectedClient} but deliberately without a token, to
 * observe how the server gates a command from an unauthenticated connection.
 *
 * @param {(client: MygramClient) => Promise<void>} body - Assertions to run
 * @returns {Promise<void>} Resolves once the client has been disconnected
 */
async function withUnauthenticatedClient(body: (client: MygramClient) => Promise<void>): Promise<void> {
  const client = new MygramClient({ host: TEST_HOST, port: TEST_PORT, timeout: 5000 });
  await client.connect();
  try {
    await body(client);
  } finally {
    client.disconnect();
  }
}

/** Common client interface for testing both implementations */
type TestClient = MygramClient | NativeMygramClient;

/**
 * Poll `predicate` until it is truthy or the deadline passes. Used by the pool
 * resilience tests to wait for out-of-band background reconnects without
 * coupling to a fixed sleep.
 */
async function waitFor(predicate: () => boolean, timeoutMs = 5000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

/**
 * Check if the MygramDB server is available
 */
async function isServerAvailable(): Promise<boolean> {
  const client = new MygramClient(connectionConfig(1000));
  try {
    await client.connect();
    client.disconnect();
    return true;
  } catch {
    return false;
  }
}

/**
 * Shared test suite that works with both client implementations
 */
function runClientTests(clientName: string, createClient: () => TestClient): void {
  describe(clientName, () => {
    let client: TestClient;

    beforeEach(async () => {
      client = createClient();
      await client.connect();
    });

    afterEach(() => {
      client.disconnect();
    });

    describe('connection', () => {
      it('should connect successfully', () => {
        expect(client.isConnected()).toBe(true);
      });

      it('should disconnect successfully', () => {
        client.disconnect();
        expect(client.isConnected()).toBe(false);
      });
    });

    describe('info', () => {
      it('should return server info', async () => {
        const info = await client.info();

        expect(info).toBeDefined();
        expect(info.version).toMatch(/^MygramDB/);
        expect(typeof info.uptimeSeconds).toBe('number');
        expect(info.uptimeSeconds).toBeGreaterThanOrEqual(0);
        expect(typeof info.totalRequests).toBe('number');
        expect(typeof info.activeConnections).toBe('number');
        expect(info.activeConnections).toBeGreaterThanOrEqual(1);
        expect(typeof info.indexSizeBytes).toBe('number');
        expect(typeof info.docCount).toBe('number');
        expect(Array.isArray(info.tables)).toBe(true);
      });
    });

    describe('config', () => {
      it('should return server config in YAML format', async () => {
        const config = await client.getConfig();

        expect(config).toBeDefined();
        expect(typeof config).toBe('string');
        expect(config.length).toBeGreaterThan(0);
        expect(config).toMatch(/api:/);
        expect(config).toMatch(/port:/);
      });
    });

    describe('replication status', () => {
      it('should return replication status', async () => {
        const status = await client.getReplicationStatus();

        expect(status).toBeDefined();
        expect(typeof status.running).toBe('boolean');
        expect(typeof status.gtid).toBe('string');
        expect(typeof status.statusStr).toBe('string');
      });
    });

    describe('debug mode', () => {
      it('should enable and disable debug mode', async () => {
        await expect(client.enableDebug()).resolves.not.toThrow();
        await expect(client.disableDebug()).resolves.not.toThrow();
      });
    });

    describe('search', () => {
      it('should execute search command', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const result = await client.search(table, 'test');

        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
        expect(result.totalCount).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(result.results)).toBe(true);
      });

      it('should execute search with limit option', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const result = await client.search(table, 'test', { limit: 5 });

        expect(result).toBeDefined();
        expect(result.results.length).toBeLessThanOrEqual(5);
      });

      it('should execute search with offset option', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const result = await client.search(table, 'test', { limit: 10, offset: 5 });

        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
      });

      it('should execute search with AND terms', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const result = await client.search(table, 'hello', { andTerms: ['world'] });

        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
      });

      it('should execute search with NOT terms', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const result = await client.search(table, 'hello', { notTerms: ['goodbye'] });

        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
      });

      it('should return debug info when debug mode is enabled', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        await client.enableDebug();
        const table = info.tables[0];
        const result = await client.search(table, 'test');
        await client.disableDebug();

        expect(result.debug).toBeDefined();
        expect(typeof result.debug!.queryTimeMs).toBe('number');
        expect(typeof result.debug!.optimization).toBe('string');
        // New v1.4.0 debug fields are optional but should be string/number when present
        if (result.debug!.sort !== undefined) {
          expect(typeof result.debug!.sort).toBe('string');
        }
        if (result.debug!.cache !== undefined) {
          expect(typeof result.debug!.cache).toBe('string');
        }
        if (result.debug!.cacheAgeMs !== undefined) {
          expect(typeof result.debug!.cacheAgeMs).toBe('number');
        }
        if (result.debug!.cacheSavedMs !== undefined) {
          expect(typeof result.debug!.cacheSavedMs).toBe('number');
        }
      });
    });

    describe('v1.6 fuzzy search', () => {
      it('should accept FUZZY 1 clause and return a valid SearchResponse', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        const result = await client.search(table, 'machne', { fuzzy: 1, limit: 5 });
        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
        expect(Array.isArray(result.results)).toBe(true);
      });

      it('should accept FUZZY 2 clause', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        const result = await client.search(table, 'unrelated', { fuzzy: 2, limit: 5 });
        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
      });
    });

    describe('v1.6 highlight', () => {
      it('should round-trip a bare HIGHLIGHT clause (or surface a server config error)', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        // HIGHLIGHT requires `memory.verify_text: ascii|all` on the server;
        // when the table is not configured for it the server returns
        // ERROR. Either outcome proves the client correctly round-trips
        // the new clause.
        try {
          const result = await client.search(table, 'test', { highlight: {}, limit: 3 });
          expect(result).toBeDefined();
          expect(Array.isArray(result.results)).toBe(true);
          for (const r of result.results) {
            expect(typeof r.snippet).toBe('string');
          }
        } catch (err) {
          expect(err).toBeInstanceOf(ProtocolError);
        }
      });

      it('should round-trip custom HIGHLIGHT tags and parameters', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        try {
          const result = await client.search(table, 'test', {
            highlight: {
              openTag: '<mark>',
              closeTag: '</mark>',
              snippetLen: 80,
              maxFragments: 2
            },
            limit: 3
          });
          expect(result).toBeDefined();
          for (const r of result.results) {
            expect(typeof r.snippet).toBe('string');
          }
        } catch (err) {
          expect(err).toBeInstanceOf(ProtocolError);
        }
      });
    });

    describe('v1.6 BM25 (_score sort)', () => {
      it('should accept SORT _score DESC (or surface a server config error)', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        try {
          const result = await client.search(table, 'test', {
            sortColumn: '_score',
            sortDesc: true,
            limit: 5
          });
          expect(result).toBeDefined();
          expect(typeof result.totalCount).toBe('number');
        } catch (err) {
          // _score sorting requires `verify_text: ascii|all` on the server;
          // when the table is not configured for it the server returns an
          // ERROR. Either outcome proves the client correctly round-trips
          // the new clause.
          expect(err).toBeInstanceOf(ProtocolError);
        }
      });
    });

    describe('v1.6 facet', () => {
      it('should round-trip a FACET command (or surface a server config error)', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        // Many test schemas have no filter columns; the server then
        // returns an ERROR. Either outcome is acceptable as long as the
        // protocol round-trips cleanly.
        try {
          const resp = await client.facet(table, 'status');
          expect(resp).toBeDefined();
          expect(Array.isArray(resp.results)).toBe(true);
          for (const v of resp.results) {
            expect(typeof v.value).toBe('string');
            expect(typeof v.count).toBe('number');
          }
        } catch (err) {
          expect(err).toBeInstanceOf(ProtocolError);
        }
      });

      it('should round-trip a scoped FACET (search text + LIMIT)', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        try {
          const resp = await client.facet(table, 'status', { query: 'test', limit: 5 });
          expect(resp).toBeDefined();
          expect(Array.isArray(resp.results)).toBe(true);
        } catch (err) {
          expect(err).toBeInstanceOf(ProtocolError);
        }
      });
    });

    describe('queries without search text (MygramDB v1.14+)', () => {
      it('lists and counts every row in match-all mode', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        const total = await client.count(table, '', { queryMode: 'matchAll' });
        const page = await client.search(table, '', { queryMode: 'matchAll', limit: 5 });

        expect(page.totalCount).toBe(total.count);
        expect(page.results.length).toBe(Math.min(5, total.count));
      });

      it('splits the rows between IS NULL and IS NOT NULL', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        const total = await client.count(table, '', { queryMode: 'matchAll' });
        const isNull = await client.count(table, '', {
          queryMode: 'matchAll',
          filters: [{ column: 'status', op: 'IS NULL' }]
        });
        const isNotNull = await client.count(table, '', {
          queryMode: 'matchAll',
          filters: [{ column: 'status', op: 'IS NOT NULL' }]
        });

        expect(isNull.count + isNotNull.count).toBe(total.count);
      });

      it('facets the rows a filter leaves without search text', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        const resp = await client.facet(table, 'status', { filters: [{ column: 'status', op: 'IS NOT NULL' }] });

        expect(Array.isArray(resp.results)).toBe(true);
      });
    });

    describe('count', () => {
      it('should execute count command', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const result = await client.count(table, 'test');

        expect(result).toBeDefined();
        expect(typeof result.count).toBe('number');
        expect(result.count).toBeGreaterThanOrEqual(0);
      });

      it('should execute count with AND terms', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const result = await client.count(table, 'hello', { andTerms: ['world'] });

        expect(result).toBeDefined();
        expect(typeof result.count).toBe('number');
      });

      it('should execute count with NOT terms', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const result = await client.count(table, 'hello', { notTerms: ['goodbye'] });

        expect(result).toBeDefined();
        expect(typeof result.count).toBe('number');
      });

      it('should return debug info when debug mode is enabled', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        await client.enableDebug();
        const table = info.tables[0];
        const result = await client.count(table, 'test');
        await client.disableDebug();

        expect(result.debug).toBeDefined();
        expect(typeof result.debug!.queryTimeMs).toBe('number');
      });
    });

    describe('search with web-style expressions', () => {
      it('should search with simple terms (AND)', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const expr = simplifySearchExpression('hello world');

        // Verify AND behavior: "world" should be in andTerms
        expect(expr.mainTerm).toBe('hello');
        expect(expr.andTerms).toEqual(['world']);

        const result = await client.search(table, expr.mainTerm, {
          andTerms: expr.andTerms,
          notTerms: expr.notTerms
        });

        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
      });

      it('should search with required terms (+)', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const expr = simplifySearchExpression('+golang +tutorial');
        const result = await client.search(table, expr.mainTerm, {
          andTerms: expr.andTerms,
          notTerms: expr.notTerms
        });

        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
      });

      it('should search with excluded terms (-)', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const expr = simplifySearchExpression('+programming -java');
        const result = await client.search(table, expr.mainTerm, {
          andTerms: expr.andTerms,
          notTerms: expr.notTerms
        });

        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
      });

      it('should search with quoted phrase', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const expr = simplifySearchExpression('"machine learning" tutorial');
        const result = await client.search(table, expr.mainTerm, {
          andTerms: expr.andTerms,
          notTerms: expr.notTerms
        });

        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
      });

      it('should search with Japanese terms and full-width space', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const expr = simplifySearchExpression('機械学習　チュートリアル');

        // Verify full-width space is treated as AND
        expect(expr.mainTerm).toBe('機械学習');
        expect(expr.andTerms).toEqual(['チュートリアル']);

        const result = await client.search(table, expr.mainTerm, {
          andTerms: expr.andTerms,
          notTerms: expr.notTerms
        });

        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
      });

      it('should count with web-style expression', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        const table = info.tables[0];
        const expr = simplifySearchExpression('+hello +world -goodbye');
        const result = await client.count(table, expr.mainTerm, {
          andTerms: expr.andTerms,
          notTerms: expr.notTerms
        });

        expect(result).toBeDefined();
        expect(typeof result.count).toBe('number');
      });
    });

    describe('v1.7 database-qualified table identity', () => {
      it('resolves a database.table identity the same as the bare name', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;

        // info.tables may already be qualified (database.table) or bare.
        const reported = info.tables[0];
        const bare = reported.includes('.') ? reported.slice(reported.indexOf('.') + 1) : reported;

        const viaReported = await client.search(reported, 'test', { limit: 5 });
        const viaBare = await client.search(bare, 'test', { limit: 5 });

        expect(viaReported.totalCount).toBe(viaBare.totalCount);
      });
    });

    describe('v1.7 searchRaw (boolean expressions)', () => {
      it('round-trips a boolean OR expression', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        const result = await client.searchRaw(table, 'hello OR world', { limit: 5 });
        expect(result).toBeDefined();
        expect(typeof result.totalCount).toBe('number');
        expect(Array.isArray(result.results)).toBe(true);
      });

      it('round-trips a grouped expression built by convertSearchExpression', async () => {
        const info = await client.info();
        if (info.tables.length === 0) return;
        const table = info.tables[0];

        const raw = convertSearchExpression('hello OR (world AND test)');
        const result = await client.searchRaw(table, raw, { limit: 5 });
        expect(typeof result.totalCount).toBe('number');
      });
    });

    describe('v1.7 runtime variables', () => {
      it('round-trips SET and SHOW VARIABLES', async () => {
        // Some builds mark all variables immutable; tolerate a server rejection
        // as long as the protocol round-trips cleanly.
        try {
          await client.setVariable('logging.level', 'info');
        } catch (err) {
          expect(err).toBeInstanceOf(ProtocolError);
        }
        const vars = await client.showVariables('logging%');
        expect(typeof vars).toBe('string');
        expect(vars.length).toBeGreaterThan(0);
      });
    });

    describe('v1.7 sync', () => {
      it('round-trips SYNC STATUS', async () => {
        const status = await client.syncStatus();
        expect(typeof status).toBe('string');
        expect(status).toContain('SYNC_STATUS');
      });

      it('round-trips SYNC STOP with no active sync', async () => {
        // With nothing running the server may answer OK or ERROR; both prove
        // the command framed correctly.
        try {
          const res = await client.syncStop();
          expect(typeof res).toBe('string');
        } catch (err) {
          expect(err).toBeInstanceOf(ProtocolError);
        }
      });
    });
  });
}

/**
 * Check if native client actually works (not just loadable)
 */
async function isNativeClientWorking(): Promise<boolean> {
  if (!isNativeAvailable()) {
    return false;
  }
  try {
    const client = createMygramClient(connectionConfig(1000));
    // Check if it's actually a native client with working methods
    if (getClientType(client) !== 'native') {
      return false;
    }
    await client.connect();
    await client.info();
    client.disconnect();
    return true;
  } catch {
    return false;
  }
}

/** Server version, as major/minor/patch. `[0, 0, 0]` when it cannot be read. */
type ServerVersion = [number, number, number];

/**
 * Read the server's version, so the blocks below covering a version-specific
 * surface skip against a server that predates it rather than fail.
 */
async function readServerVersion(): Promise<ServerVersion> {
  const client = new MygramClient(connectionConfig(1000));
  try {
    await client.connect();
    const { version } = await client.info();
    client.disconnect();
    const parsed = /(\d+)\.(\d+)\.(\d+)/.exec(version);
    return parsed ? [Number(parsed[1]), Number(parsed[2]), Number(parsed[3])] : [0, 0, 0];
  } catch {
    return [0, 0, 0];
  }
}

/**
 * Whether `version` is at least `minimum`, compared field by field so 1.10.0
 * sorts above 1.9.0 rather than below it as a string would.
 */
function atLeastVersion(version: ServerVersion, minimum: ServerVersion): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (version[i] !== minimum[i]) {
      return version[i] > minimum[i];
    }
  }
  return true;
}

describe('Integration Tests', async () => {
  if (!E2E_ENABLED) {
    it.skip('e2e suite is opt-in: set MYGRAM_E2E=1 and MYGRAM_PORT to run it', () => {});
    return;
  }
  const serverAvailable = await isServerAvailable();
  const nativeWorking = serverAvailable ? await isNativeClientWorking() : false;
  const serverVersion: ServerVersion = serverAvailable ? await readServerVersion() : [0, 0, 0];
  const isV19 = atLeastVersion(serverVersion, [1, 9, 0]);
  const isV110 = atLeastVersion(serverVersion, [1, 10, 0]);
  const isV114 = atLeastVersion(serverVersion, [1, 14, 0]);

  // Against an arbitrary developer machine an absent server is a reason to skip.
  // Under the docker harness it is a failure: that harness booted a server and
  // waited for its readiness probe, so an unreachable one means the client cannot
  // talk to it — and skipping the whole suite would still exit 0 and read as a
  // pass, which is how a broken connection stays invisible.
  describe.runIf(SEEDED && !serverAvailable)('docker harness', () => {
    it('reaches the server the harness booted', () => {
      expect(serverAvailable).toBe(true);
    });
  });

  describe.skipIf(!serverAvailable)('with real server', () => {
    // Test pure JavaScript client
    runClientTests('MygramClient (JavaScript)', () => new MygramClient(connectionConfig(5000)));

    // Test native client if it actually works
    describe.skipIf(!nativeWorking)('NativeMygramClient (C++)', () => {
      runClientTests('NativeMygramClient', () => createMygramClient(connectionConfig(5000)) as NativeMygramClient);
    });

    // Test client factory
    describe('createMygramClient factory', () => {
      it('should create a client that connects successfully', async () => {
        const client = createMygramClient(connectionConfig(5000));
        await client.connect();

        expect(client.isConnected()).toBe(true);

        const clientType = getClientType(client);
        expect(['native', 'javascript']).toContain(clientType);

        client.disconnect();
      });

      it('should force JavaScript implementation when requested', async () => {
        const client = createMygramClient(connectionConfig(5000), true);
        await client.connect();

        expect(getClientType(client)).toBe('javascript');
        expect(client).toBeInstanceOf(MygramClient);

        client.disconnect();
      });

      it('isNativeAvailable should return boolean', () => {
        const available = isNativeAvailable();
        expect(typeof available).toBe('boolean');
        console.log(`Native client available: ${available}`);
      });
    });

    // Tests for new methods only available on MygramClient (JS)
    describe('MygramClient new methods (JS only)', () => {
      let jsClient: MygramClient;

      beforeEach(async () => {
        jsClient = new MygramClient(connectionConfig(5000));
        await jsClient.connect();
      });

      afterEach(() => {
        jsClient.disconnect();
      });

      it('should get cache stats', async () => {
        const stats = await jsClient.cacheStats();
        expect(stats).toBeDefined();
        expect(typeof stats.enabled).toBe('boolean');
        expect(typeof stats.hits).toBe('number');
        expect(typeof stats.misses).toBe('number');
        expect(typeof stats.hitRate).toBe('number');
      });

      it('should clear cache without error', async () => {
        await expect(jsClient.cacheClear()).resolves.not.toThrow();
      });

      it('should get dump status', async () => {
        const status = await jsClient.dumpStatus();
        expect(status).toBeDefined();
        expect(typeof status.status).toBe('string');
        expect(typeof status.tablesTotal).toBe('number');
        expect(typeof status.tablesProcessed).toBe('number');
        expect(typeof status.elapsedSeconds).toBe('number');
      });

      it('should optimize a specific table', async () => {
        const serverInfo = await jsClient.info();
        if (serverInfo.tables.length === 0) return;
        const table = serverInfo.tables[0];
        await expect(jsClient.optimize(table)).resolves.not.toThrow();
      });
    });

    // Deterministic assertions against the fixed dataset seeded by
    // tests/docker/run-e2e.sh. See tests/docker/mysql-init/02-seed.sql.
    describe.skipIf(!SEEDED)('seeded dataset (docker e2e)', () => {
      let client: MygramClient;
      const TABLE = 'testdb.articles'; // database-qualified identity (v1.7)

      const ids = (r: { results: { primaryKey: string }[] }): string[] => r.results.map((d) => d.primaryKey).sort();

      beforeEach(async () => {
        client = new MygramClient(connectionConfig(5000));
        await client.connect();
      });
      afterEach(() => client.disconnect());

      it('search resolves a database-qualified identity to the seeded rows', async () => {
        const res = await client.search(TABLE, 'python');
        expect(res.totalCount).toBe(1);
        expect(ids(res)).toEqual(['3']);
      });

      it('quotes a multi-word phrase and excludes disabled rows', async () => {
        // id 6 also contains "machine learning" but is enabled=0 (hidden).
        const res = await client.search(TABLE, 'machine learning');
        expect(res.totalCount).toBe(1);
        expect(ids(res)).toEqual(['3']);
      });

      it('matches Japanese content', async () => {
        const res = await client.search(TABLE, '機械学習');
        expect(res.totalCount).toBe(2);
        expect(ids(res)).toEqual(['1', '5']);
      });

      it('count matches a single row', async () => {
        const res = await client.count(TABLE, 'golang');
        expect(res.count).toBe(1);
      });

      it('searchRaw evaluates a boolean OR expression', async () => {
        const res = await client.searchRaw(TABLE, 'ruby OR python');
        expect(res.totalCount).toBe(2);
        expect(ids(res)).toEqual(['2', '3']);
      });

      it('searchRaw evaluates a nested OR group under AND', async () => {
        // The expression is sent unquoted so the server parses the grouping;
        // ruby ∩ (rails ∪ python) = {2}.
        const res = await client.searchRaw(TABLE, 'ruby AND (rails OR python)');
        expect(res.totalCount).toBe(1);
        expect(ids(res)).toEqual(['2']);
      });

      it('bare and qualified names resolve identically (single-database)', async () => {
        const qualified = await client.search('testdb.articles', 'python');
        const bare = await client.search('articles', 'python');
        expect(bare.totalCount).toBe(qualified.totalCount);
        expect(bare.totalCount).toBe(1);
      });

      it('facet aggregates enabled rows by category', async () => {
        const resp = await client.facet(TABLE, 'category');
        const byValue = Object.fromEntries(resp.results.map((v) => [v.value, v.count]));
        expect(byValue.tech).toBe(3);
        expect(byValue.science).toBe(2);
      });

      it('get returns a seeded document by primary key', async () => {
        const doc = await client.get(TABLE, '1');
        expect(doc.primaryKey).toBe('1');
        expect(doc.fields.category).toBe('tech');
      });

      it('searchWithHighlights returns a snippet wrapping the match', async () => {
        const res = await client.searchWithHighlights(TABLE, 'python', {
          highlight: { openTag: '<em>', closeTag: '</em>' }
        });
        expect(res.totalCount).toBe(1);
        expect(res.results[0].snippet).toContain('<em>python</em>');
      });
    });

    // Query surface introduced in MygramDB v1.9, asserted against the fixed
    // dataset. See tests/docker/mysql-init/02-seed.sql for the seeded statuses
    // and categories these depend on.
    describe.skipIf(!SEEDED || !isV19)('v1.9 query surface (seeded dataset)', () => {
      const TABLE = 'testdb.articles';

      const ids = (r: { results: { primaryKey: string }[] }): string[] => r.results.map((d) => d.primaryKey).sort();
      const order = (r: { results: { primaryKey: string }[] }): string[] => r.results.map((d) => d.primaryKey);

      it('boolean queryMode evaluates an OR expression', async () => {
        await withConnectedClient(async (client) => {
          const res = await client.search(TABLE, 'ruby OR python', { queryMode: 'boolean' });
          expect(res.totalCount).toBe(2);
          expect(ids(res)).toEqual(['2', '3']);
        });
      });

      it('boolean queryMode evaluates a nested group', async () => {
        await withConnectedClient(async (client) => {
          const res = await client.search(TABLE, 'ruby AND (rails OR python)', { queryMode: 'boolean' });
          expect(res.totalCount).toBe(1);
          expect(ids(res)).toEqual(['2']);
        });
      });

      it('boolean queryMode combines an expression with a filter', async () => {
        // The reason queryMode exists: searchRaw takes an expression but no
        // filters, so this combination was previously unreachable.
        await withConnectedClient(async (client) => {
          const res = await client.search(TABLE, 'ruby OR python', {
            queryMode: 'boolean',
            filters: { category: 'science' }
          });
          expect(res.totalCount).toBe(1);
          expect(ids(res)).toEqual(['3']);
        });
      });

      it('literal mode matches a reserved word as text rather than as an operator', async () => {
        // Same input as above without queryMode: quoted, so the server looks for
        // the phrase "ruby OR python", which no document contains.
        await withConnectedClient(async (client) => {
          const res = await client.search(TABLE, 'ruby OR python');
          expect(res.totalCount).toBe(0);
        });
      });

      it('filters with a greater-than comparison', async () => {
        // 機械学習 matches ids 1 (status 1) and 5 (status 3).
        await withConnectedClient(async (client) => {
          const res = await client.search(TABLE, '機械学習', { filters: { status: { op: '>', value: '1' } } });
          expect(res.totalCount).toBe(1);
          expect(ids(res)).toEqual(['5']);
        });
      });

      it('filters with a not-equal comparison', async () => {
        await withConnectedClient(async (client) => {
          const res = await client.search(TABLE, '機械学習', { filters: { category: { op: '!=', value: 'tech' } } });
          expect(res.totalCount).toBe(1);
          expect(ids(res)).toEqual(['5']);
        });
      });

      it('filters a range through two conditions on one column', async () => {
        // The array form is what makes two conditions on one column expressible.
        await withConnectedClient(async (client) => {
          const res = await client.search(TABLE, '機械学習', {
            filters: [
              { column: 'status', op: '>=', value: '1' },
              { column: 'status', op: '<=', value: '2' }
            ]
          });
          expect(res.totalCount).toBe(1);
          expect(ids(res)).toEqual(['1']);
        });
      });

      it('treats a bare filter record as equality', async () => {
        await withConnectedClient(async (client) => {
          const res = await client.search(TABLE, '機械学習', { filters: { status: '3' } });
          expect(ids(res)).toEqual(['5']);
        });
      });

      it('applies a comparison filter to count', async () => {
        await withConnectedClient(async (client) => {
          const res = await client.count(TABLE, '機械学習', { filters: { status: { op: '>', value: '1' } } });
          expect(res.count).toBe(1);
        });
      });

      it('reports the distinct-value total alongside a limited facet page', async () => {
        await withConnectedClient(async (client) => {
          const resp = await client.facet(TABLE, 'category', { limit: 1 });
          expect(resp.results).toHaveLength(1);
          expect(resp.totalCount).toBe(2);
        });
      });

      it('pages through facet values with offset', async () => {
        await withConnectedClient(async (client) => {
          const first = await client.facet(TABLE, 'category', { limit: 1 });
          const second = await client.facet(TABLE, 'category', { limit: 1, offset: 1 });
          expect(second.results).toHaveLength(1);
          expect(second.totalCount).toBe(2);
          expect(second.results[0].value).not.toBe(first.results[0].value);

          const paged = [first.results[0], second.results[0]].map((v) => v.value).sort();
          expect(paged).toEqual(['science', 'tech']);
        });
      });

      it('orders by ascending primary key when sortDesc is false', async () => {
        // Descending is the server default, so ascending has to be requested
        // explicitly — the clause used to be dropped without a sortColumn.
        await withConnectedClient(async (client) => {
          expect(order(await client.search(TABLE, '機械学習', { sortDesc: false }))).toEqual(['1', '5']);
          expect(order(await client.search(TABLE, '機械学習', { sortDesc: true }))).toEqual(['5', '1']);
        });
      });
    });

    // Five rows are visible: tech {1, 2, 4} and science {3, 5}, all with a
    // non-NULL status.
    describe.skipIf(!SEEDED || !isV114)('v1.14 queries without search text (seeded dataset)', () => {
      const TABLE = 'testdb.articles';

      const ids = (r: { results: { primaryKey: string }[] }): string[] => r.results.map((d) => d.primaryKey).sort();

      it('a match-all search page agrees with a match-all count', async () => {
        await withConnectedClient(async (client) => {
          const total = await client.count(TABLE, '', { queryMode: 'matchAll' });
          const page = await client.search(TABLE, '', { queryMode: 'matchAll', limit: 2 });
          expect(total.count).toBe(5);
          expect(page.totalCount).toBe(total.count);
          expect(page.results.length).toBe(2);
        });
      });

      it('match-all narrowed by a filter', async () => {
        await withConnectedClient(async (client) => {
          const res = await client.search(TABLE, '', { queryMode: 'matchAll', filters: { category: 'tech' } });
          const count = await client.count(TABLE, '', { queryMode: 'matchAll', filters: { category: 'tech' } });
          expect(ids(res)).toEqual(['1', '2', '4']);
          expect(count.count).toBe(3);
        });
      });

      it('IS NULL and IS NOT NULL split the rows', async () => {
        await withConnectedClient(async (client) => {
          const isNull = await client.count(TABLE, '', {
            queryMode: 'matchAll',
            filters: [{ column: 'status', op: 'IS NULL' }]
          });
          const isNotNull = await client.count(TABLE, '', {
            queryMode: 'matchAll',
            filters: [{ column: 'status', op: 'IS NOT NULL' }]
          });
          expect(isNull.count).toBe(0);
          expect(isNotNull.count).toBe(5);
        });
      });

      it('highlights rows narrowed by IS NOT NULL, and stays in step', async () => {
        await withConnectedClient(async (client) => {
          const res = await client.search(TABLE, 'python', {
            filters: [{ column: 'status', op: 'IS NOT NULL' }],
            highlight: {}
          });
          expect(res.results.length).toBeGreaterThan(0);
          for (const row of res.results) expect(row.snippet).toContain('<em>');
          expect((await client.count(TABLE, 'python')).count).toBe(res.totalCount);
        });
      });

      it('facets a filtered row set without search text', async () => {
        await withConnectedClient(async (client) => {
          const resp = await client.facet(TABLE, 'category', { filters: { status: '1' } });
          expect(resp.results.map((v) => [v.value, v.count])).toEqual([['tech', 3]]);
        });
      });

      it('a boolean count equals the boolean search total', async () => {
        await withConnectedClient(async (client) => {
          const search = await client.search(TABLE, 'ruby OR python', { queryMode: 'boolean' });
          const count = await client.count(TABLE, 'ruby OR python', { queryMode: 'boolean' });
          expect(search.totalCount).toBe(2);
          expect(count.count).toBe(search.totalCount);
        });
      });

      it('a ready server reports no readiness reason', async () => {
        await withConnectedClient(async (client) => {
          const info = await client.info();
          expect(info.ready).toBe(true);
          expect(info.readinessReason).toBeUndefined();
        });
      });
    });

    // Protocol surface introduced in MygramDB v1.10.
    describe.skipIf(!isV110)('v1.10 protocol surface', () => {
      it('reports readiness on INFO', async () => {
        await withConnectedClient(async (client) => {
          const info = await client.info();
          expect(info.dataInitialized).toBe(true);
          expect(info.ready).toBe(true);
        });
      });

      it('rejects an unknown table with a typed error code', async () => {
        await withConnectedClient(async (client) => {
          const error = await client.search('no_such_table', 'python').catch((e: unknown) => e);
          expect(error).toBeInstanceOf(ServerError);
          expect((error as ServerError).code).toBe(ErrorCode.TableNotFound);
          // The message holds the human-readable remainder, without the code.
          expect((error as ServerError).message).not.toMatch(/^\d+\s/);
          expect((error as ServerError).rawFrame).toContain(`${ErrorCode.TableNotFound}`);
        });
      });

      it('reports the replication diagnostics fields', async () => {
        await withConnectedClient(async (client) => {
          const status = await client.getReplicationStatus();
          expect(typeof status.state).toBe('string');
          expect(typeof status.crcErrors).toBe('number');
          expect(typeof status.schemaIncompatible).toBe('boolean');
          // Stamped where the replication position advances, so it measures
          // progress rather than connectivity.
          expect(typeof status.secondsSinceLastApplied).toBe('number');
        });
      });

      // Only meaningful when the harness configured a token; a server started
      // without one leaves the administrative commands ungated.
      describe.skipIf(!ADMIN_TOKEN)('administrative authentication', () => {
        it('serves ordinary search traffic without a token', async () => {
          await withUnauthenticatedClient(async (client) => {
            await expect(client.search('testdb.articles', 'python')).resolves.toBeDefined();
          });
        });

        it('refuses an administrative command without a token', async () => {
          await withUnauthenticatedClient(async (client) => {
            const error = await client.cacheStats().catch((e: unknown) => e);
            expect(error).toBeInstanceOf(ServerError);
            expect(isAuthRequiredErrorCode((error as ServerError).code)).toBe(true);
          });
        });

        it('authenticates an already-open connection with authenticate()', async () => {
          await withUnauthenticatedClient(async (client) => {
            await client.authenticate(ADMIN_TOKEN);
            await expect(client.cacheStats()).resolves.toBeDefined();
          });
        });

        it('rejects a wrong token on connect rather than half-opening', async () => {
          const wrong = new MygramClient({ host: TEST_HOST, port: TEST_PORT, timeout: 5000, adminToken: 'wrong' });
          await expect(wrong.connect()).rejects.toBeInstanceOf(ServerError);
          expect(wrong.isConnected()).toBe(false);
        });

        it('authenticates every pooled connection', async () => {
          const pool = new MygramPool({ connection: connectionConfig(15000), size: 2, keepAliveIntervalMs: 0 });
          await pool.start();
          try {
            expect(pool.metrics().healthyConnections).toBe(2);
            // An administrative command over a pooled connection only succeeds
            // if that connection authenticated as it opened.
            const stats = await pool.withClient((client) => client.cacheStats(), { idempotent: true });
            expect(typeof stats.hits).toBe('number');
          } finally {
            await pool.close();
          }
        });
      });
    });
  });

  describe.skipIf(!serverAvailable || !SEEDED)('connection pool (seeded dataset)', () => {
    const TABLE = 'testdb.articles';
    const POOL_SIZE = 12;
    const BURST = 500;
    let pool: MygramPool;

    beforeAll(async () => {
      pool = new MygramPool({
        connection: connectionConfig(15000),
        size: POOL_SIZE,
        maxQueue: BURST * 2, // absorb the whole burst rather than shed it
        queueTimeoutMs: 15000,
        keepAliveIntervalMs: 0
      });
      await pool.start();
    });

    afterAll(async () => {
      await pool.close();
    });

    it('starts every connection', () => {
      const metrics = pool.metrics();
      expect(metrics.totalConnections).toBe(POOL_SIZE);
      expect(metrics.healthyConnections).toBe(POOL_SIZE);
    });

    it('sustains a burst of concurrent searches across the pool', async () => {
      const responses = await Promise.all(Array.from({ length: BURST }, () => pool.search(TABLE, 'python')));

      expect(responses).toHaveLength(BURST);
      for (const res of responses) {
        expect(res.totalCount).toBeGreaterThanOrEqual(0);
      }

      const metrics = pool.metrics();
      expect(metrics.completed).toBeGreaterThanOrEqual(BURST);
      expect(metrics.inFlight).toBe(0); // every slot released
      expect(metrics.queueDepth).toBe(0);
      expect(metrics.rejectedOverload).toBe(0); // queue was large enough
      // Concurrency is bounded by the pool size, so latency stays measurable.
      expect(metrics.latencyP99Ms).toBeGreaterThanOrEqual(metrics.latencyP50Ms);
    });

    it('mixes query types under load without cross-talk', async () => {
      const [search, count, doc] = await Promise.all([
        pool.search(TABLE, 'golang'),
        pool.count(TABLE, 'golang'),
        pool.get(TABLE, '1')
      ]);

      expect(search.totalCount).toBe(count.count);
      expect(doc.primaryKey).toBe('1');
    });

    it('routes each distinct query to its own response under heavy concurrency', async () => {
      // A burst of the SAME query cannot detect response misrouting - every
      // answer is identical. This drives many DIFFERENT queries with known
      // result sets, shuffled and fired concurrently, so a slot handing one
      // caller another caller's response would fail the per-query assertion.
      const cases: { q: string; ids: string[] }[] = [
        { q: 'python', ids: ['3'] },
        { q: 'ruby', ids: ['2'] },
        { q: 'golang', ids: ['4'] },
        { q: 'rails', ids: ['2'] },
        { q: 'programming', ids: ['2'] },
        { q: 'tutorial', ids: ['4'] },
        { q: 'basics', ids: ['3'] },
        { q: 'machine learning', ids: ['3'] },
        { q: '機械学習', ids: ['1', '5'] }
      ];

      const jobs = Array.from({ length: 360 }, (_, i) => cases[i % cases.length]);
      for (let i = jobs.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [jobs[i], jobs[j]] = [jobs[j], jobs[i]];
      }

      const responses = await Promise.all(jobs.map((job) => pool.search(TABLE, job.q).then((res) => ({ job, res }))));

      for (const { job, res } of responses) {
        const expected = [...job.ids].sort();
        expect(res.results.map((d) => d.primaryKey).sort()).toEqual(expected);
        expect(res.totalCount).toBe(job.ids.length);
      }
    });

    it('runs administrative commands through withClient', async () => {
      const info = await pool.withClient((client) => client.info(), { idempotent: true });
      expect(info.version).toMatch(/^MygramDB/);
    });
  });

  describe.skipIf(!serverAvailable || !SEEDED)('connection pool resilience (seeded dataset)', () => {
    const TABLE = 'testdb.articles';

    it('heals after every pooled connection is dropped underneath it', async () => {
      // Models a server restart / network blip: the sockets die while the pool
      // still believes them healthy. The pool must notice on next use, retire
      // the dead slots, reconnect out of band, and resume serving correct data.
      const pool = new MygramPool({
        connection: connectionConfig(15000),
        size: 4,
        readRetries: 2,
        reconnectBackoffMs: [50, 250],
        queueTimeoutMs: 15000,
        keepAliveIntervalMs: 0
      });
      await pool.start();

      try {
        expect(pool.metrics().healthyConnections).toBe(4);

        // Destroy every live socket out from under the pool.
        const slots = (pool as unknown as { slots: { client: { disconnect(): void } }[] }).slots;
        for (const slot of slots) {
          slot.client.disconnect();
        }

        // The first commands hit dead sockets; retries and background reconnects
        // absorb the disruption. Transient failures during recovery are expected.
        await Promise.allSettled(Array.from({ length: 8 }, () => pool.search(TABLE, 'python')));

        // Background reconnects heal every slot.
        await waitFor(() => pool.metrics().healthyConnections === 4);
        expect(pool.metrics().reconnects).toBeGreaterThanOrEqual(4);

        // Once healed the pool returns correct results again.
        const res = await pool.search(TABLE, 'python');
        expect(res.totalCount).toBe(1);
        expect(res.results.map((d) => d.primaryKey)).toEqual(['3']);
      } finally {
        await pool.close();
      }
    });
  });

  describe.skipIf(!serverAvailable || !SEEDED)('connection pool backpressure (seeded dataset)', () => {
    const TABLE = 'testdb.articles';

    it('sheds excess callers with PoolOverloadError while saturated', async () => {
      // size 1 + maxQueue 1: at most one in-flight command and one queued
      // waiter, so a concurrent burst beyond that is shed immediately rather
      // than buffered without bound.
      const pool = new MygramPool({
        connection: connectionConfig(15000),
        size: 1,
        maxQueue: 1,
        queueTimeoutMs: 15000,
        keepAliveIntervalMs: 0
      });
      await pool.start();

      try {
        const results = await Promise.allSettled(Array.from({ length: 8 }, () => pool.search(TABLE, 'python')));

        const rejected = results.filter((r) => r.status === 'rejected');
        expect(rejected.length).toBeGreaterThan(0);
        for (const r of rejected) {
          expect((r as PromiseRejectedResult).reason).toBeInstanceOf(PoolOverloadError);
        }
        expect(pool.metrics().rejectedOverload).toBeGreaterThan(0);

        // The calls that were admitted (the slot + the single queued waiter)
        // still returned correct data, proving shedding does not corrupt the
        // ones that got through.
        const fulfilled = results.filter(
          (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof pool.search>>> => r.status === 'fulfilled'
        );
        expect(fulfilled.length).toBeGreaterThanOrEqual(2);
        for (const r of fulfilled) {
          expect(r.value.totalCount).toBe(1);
          expect(r.value.results.map((d) => d.primaryKey)).toEqual(['3']);
        }
      } finally {
        await pool.close();
      }
    });
  });

  describe.skipIf(serverAvailable)('without server', () => {
    it('should skip tests when server is not available', () => {
      console.log('MygramDB server is not available, skipping integration tests');
      expect(true).toBe(true);
    });
  });
});
