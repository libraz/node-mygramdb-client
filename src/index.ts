/**
 * MygramDB Client for Node.js
 *
 * A high-performance client library for MygramDB - an in-memory full-text search engine
 * that answers queries from memory rather than an on-disk MySQL FULLTEXT index,
 * kept in sync by MySQL replication.
 *
 * @packageDocumentation
 */

export { MygramClient } from './client.js';
export { createMygramClient, getClientType, isNativeAvailable, simplifySearchExpression } from './client-factory.js';
export { parseTableIdentity, qualifyTableIdentity } from './command-utils.js';
export type { ErrorCodeValue } from './error-codes.js';
export { ErrorCode, isAuthRequiredErrorCode, isConnectionLostErrorCode, isRetryableErrorCode } from './error-codes.js';
export {
  CircuitOpenError,
  ConnectionError,
  InputValidationError,
  MygramError,
  PoolOverloadError,
  ProtocolError,
  ServerError,
  TimeoutError
} from './errors.js';
export type { SimplifiedExpression } from './native-client.js';
export { NativeMygramClient } from './native-client.js';
export type {
  CircuitBreakerConfig,
  CircuitState,
  MygramPoolConfig,
  PoolEvent,
  PooledClient,
  PooledClientFactory,
  PoolMetrics
} from './pool.js';
export { MygramPool } from './pool.js';
export type { SearchExpression } from './search-expression.js';
export {
  convertSearchExpression,
  hasComplexExpression,
  parseSearchExpression,
  parseSearchExpressionNative,
  simplifySearchExpression as simplifySearchExpressionJS,
  toQueryString
} from './search-expression.js';
export type {
  CacheStats,
  ClientConfig,
  CountOptions,
  CountResponse,
  DebugInfo,
  Document,
  DumpStatus,
  FacetOptions,
  FacetResponse,
  FacetValue,
  FilterCondition,
  FilterOperator,
  FilterSpec,
  FilterValue,
  HighlightOptions,
  PresenceFilterCondition,
  PresenceFilterOperator,
  QueryMode,
  ReplicationState,
  ReplicationStatus,
  SearchOptions,
  SearchRawOptions,
  SearchResponse,
  SearchResult,
  ServerInfo
} from './types.js';
