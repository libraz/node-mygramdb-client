/**
 * Wire-command builders shared between the JavaScript and native clients.
 *
 * Each builder validates inputs and returns the assembled command string
 * (without trailing CRLF). This keeps protocol-formatting concerns in one
 * place so both transports stay in sync.
 */

import {
  ensureQueryLengthWithinLimit,
  ensureSafeCommandValue,
  ensureSafeIdentifier,
  ensureSafeStringArray,
  escapeQueryString,
  isBlankQuery,
  isPresenceOperator,
  type NormalizedFilter,
  normalizeFilters,
  quoteCommandArgument,
  validateFacetColumn,
  validateFuzzy,
  validateHighlight
} from './command-utils.js';
import { InputValidationError } from './errors.js';
import type { CountOptions, FacetOptions, QueryMode, SearchOptions, SearchRawOptions } from './types.js';

/**
 * Render the search text for the requested query mode as wire tokens.
 *
 * Literal mode routes through {@link escapeQueryString}, which quotes reserved
 * words, whitespace and grouping characters so user text is matched as a
 * phrase. Boolean mode sends the expression verbatim so the server's AST parser
 * sees the `AND`/`OR`/`NOT` operators and parentheses, and only rejects control
 * characters. Match-all mode sends no token and requires an empty query; the
 * other modes refuse a query that is empty or only whitespace. Mirrors the C++
 * client's `Search` with `SearchOptions::query_mode`.
 *
 * @param {string} query - Raw search text
 * @param {QueryMode} queryMode - Requested interpretation
 * @param {string} fieldName - Field name for clearer error messages
 * @returns {string[]} Zero or one wire token
 * @throws {InputValidationError} When the query does not fit its mode
 */
function renderSearchText(query: string, queryMode: QueryMode, fieldName: string): string[] {
  if (queryMode === 'matchAll') {
    if (query !== '') {
      throw new InputValidationError(`Input for ${fieldName} must be empty in matchAll query mode`);
    }
    return [];
  }
  if (queryMode !== 'literal' && queryMode !== 'boolean') {
    throw new InputValidationError(`Invalid query mode "${queryMode}": must be one of literal, boolean, matchAll`);
  }
  if (isBlankQuery(query)) {
    throw new InputValidationError(
      `Input for ${fieldName} must not be empty or whitespace only; use the matchAll query mode to list rows`
    );
  }
  return [queryMode === 'boolean' ? ensureSafeCommandValue(query, fieldName) : escapeQueryString(query, fieldName)];
}

/**
 * Append the AND and NOT terms, then one `FILTER <column> <op> <value>` clause
 * per condition; `IS NULL` and `IS NOT NULL` carry no value token.
 *
 * @param {string[]} parts - Command token list to append to
 * @param {string[]} andTerms - Validated AND terms
 * @param {string[]} notTerms - Validated NOT terms
 * @param {NormalizedFilter[]} filters - Normalized conditions
 * @returns {void}
 */
function appendTermsAndFilters(
  parts: string[],
  andTerms: string[],
  notTerms: string[],
  filters: NormalizedFilter[]
): void {
  andTerms.forEach((term) => {
    parts.push('AND', escapeQueryString(term, 'andTerms'));
  });
  notTerms.forEach((term) => {
    parts.push('NOT', escapeQueryString(term, 'notTerms'));
  });
  filters.forEach(({ column, op, value }) => {
    if (isPresenceOperator(op)) {
      parts.push('FILTER', column, op);
    } else {
      parts.push('FILTER', column, op, escapeQueryString(value, `filters.${column}.value`));
    }
  });
}

/**
 * Append the LIMIT / OFFSET clause to a command's token list, matching the
 * C++ client's `AppendLimitOffset`:
 *
 * - `limit > 0` and `offset > 0` emits the atomic `LIMIT <offset>,<limit>`.
 * - `limit > 0` and `offset === 0` emits `LIMIT <limit>`.
 * - `limit === 0` and `offset > 0` emits a bare `OFFSET <offset>` so the
 *   server still skips the first `<offset>` results.
 *
 * @param {string[]} parts - Command token list to append to
 * @param {number} limit - Result limit (0 = server default)
 * @param {number} offset - Result offset
 * @returns {void}
 */
function appendLimitOffset(parts: string[], limit: number, offset: number): void {
  if (limit > 0 && offset > 0) {
    parts.push('LIMIT', `${offset},${limit}`);
  } else if (limit > 0) {
    parts.push('LIMIT', `${limit}`);
  } else if (offset > 0) {
    parts.push('OFFSET', `${offset}`);
  }
}

/**
 * Build a `SEARCH` command line.
 *
 * - `offset > 0` and `limit > 0` emits `LIMIT <offset>,<limit>`.
 * - `offset > 0` and `limit === 0` emits a bare `OFFSET <offset>` so the
 *   server does not silently drop the offset (matches the C++ client fix).
 * - `offset === 0` emits `LIMIT <limit>`.
 *
 * @param {string} table - Table name
 * @param {string} query - Search query text
 * @param {SearchOptions} options - Search options
 * @param {number} maxQueryLength - Configured query length limit
 * @returns {string} Wire command (no trailing CRLF)
 */
export function buildSearchCommand(
  table: string,
  query: string,
  options: SearchOptions,
  maxQueryLength: number
): string {
  const {
    queryMode = 'literal',
    limit = 1000,
    offset = 0,
    andTerms = [],
    notTerms = [],
    filters,
    sortColumn = '',
    sortDesc = true,
    fuzzy = 0,
    highlight
  } = options;

  const safeTable = ensureSafeIdentifier(table, 'table');
  const searchText = renderSearchText(query, queryMode, 'query');
  ensureSafeStringArray(andTerms, 'andTerms');
  ensureSafeStringArray(notTerms, 'notTerms');
  const safeFilters = normalizeFilters(filters);
  const safeSortColumn = sortColumn ? ensureSafeIdentifier(sortColumn, 'sortColumn') : '';
  validateFuzzy(fuzzy);
  validateHighlight(highlight);
  if (queryMode === 'matchAll' && (highlight || fuzzy > 0 || safeSortColumn === '_score')) {
    throw new InputValidationError('HIGHLIGHT, FUZZY and SORT _score require search text');
  }

  ensureQueryLengthWithinLimit(
    {
      query,
      andTerms,
      notTerms,
      filters: safeFilters,
      sortColumn: safeSortColumn,
      highlight
    },
    maxQueryLength
  );

  const parts: string[] = ['SEARCH', safeTable, ...searchText];
  appendTermsAndFilters(parts, andTerms, notTerms, safeFilters);

  if (safeSortColumn) {
    parts.push('SORT', sortColumnToWire(safeSortColumn), sortDesc ? 'DESC' : 'ASC');
  } else if (!sortDesc) {
    // Ascending primary-key order must be requested explicitly; descending is
    // the server default and needs no clause. Mirrors the C++ client.
    parts.push('SORT', 'ASC');
  }

  if (fuzzy > 0) {
    parts.push('FUZZY', `${fuzzy}`);
  }

  appendHighlightClause(parts, highlight);
  appendLimitOffset(parts, limit, offset);

  return parts.join(' ');
}

/**
 * Append the HIGHLIGHT clause (and its TAG / SNIPPET_LEN / MAX_FRAGMENTS
 * sub-options) when highlight options are present. Tag text goes through
 * {@link escapeQueryString} like every other wire-bound value, so a tag
 * equal to a protocol keyword or containing whitespace, a quote or a
 * parenthesis still reaches the server as the literal bytes it was given.
 *
 * @param {string[]} parts - Command token list to append to
 * @param {SearchOptions['highlight']} highlight - Highlight options (no-op when undefined)
 * @returns {void}
 */
function appendHighlightClause(parts: string[], highlight: SearchOptions['highlight']): void {
  if (!highlight) return;
  parts.push('HIGHLIGHT');
  const openTag = highlight.openTag ?? '';
  const closeTag = highlight.closeTag ?? '';
  if (openTag !== '' && closeTag !== '') {
    parts.push(
      'TAG',
      escapeQueryString(openTag, 'highlight.openTag'),
      escapeQueryString(closeTag, 'highlight.closeTag')
    );
  }
  if (highlight.snippetLen && highlight.snippetLen > 0) {
    parts.push('SNIPPET_LEN', `${highlight.snippetLen}`);
  }
  if (highlight.maxFragments && highlight.maxFragments > 0) {
    parts.push('MAX_FRAGMENTS', `${highlight.maxFragments}`);
  }
}

/**
 * Build a `SEARCH` command line that sends a pre-built boolean expression
 * (MygramDB v1.7+).
 *
 * The raw expression (e.g. `python OR (ruby AND rails)`) is sent verbatim rather
 * than as a quoted token: the server treats a quoted phrase that embeds
 * `AND`/`OR`/`NOT` as a literal phrase, so passing the expression unquoted lets
 * the server tokenize it and have its AST parser interpret the operators and
 * grouping. Only control characters are rejected. This mirrors the reference
 * C++ client's `SearchRaw`. Use this with the output of
 * {@link ../search-expression.convertSearchExpression} when boolean grouping
 * semantics must be preserved rather than decomposed into AND/NOT clauses.
 *
 * @param {string} table - Table name (bare or `database.table`)
 * @param {string} rawQuery - Pre-built boolean expression
 * @param {SearchRawOptions} options - Limit/offset/highlight options
 * @returns {string} Wire command (no trailing CRLF)
 * @throws {InputValidationError} When the table or expression is invalid
 */
export function buildSearchRawCommand(table: string, rawQuery: string, options: SearchRawOptions): string {
  const { limit = 0, offset = 0, highlight } = options;

  const safeTable = ensureSafeIdentifier(table, 'table');
  if (rawQuery === '') {
    throw new InputValidationError('Input for rawQuery must not be empty');
  }
  const safeQuery = ensureSafeCommandValue(rawQuery, 'rawQuery');
  validateHighlight(highlight);

  const parts: string[] = ['SEARCH', safeTable, safeQuery];
  appendHighlightClause(parts, highlight);
  appendLimitOffset(parts, limit, offset);
  return parts.join(' ');
}

/**
 * Build a `COUNT` command line.
 *
 * @param {string} table - Table name
 * @param {string} query - Search query text
 * @param {CountOptions} options - Count options
 * @param {number} maxQueryLength - Configured query length limit
 * @returns {string} Wire command (no trailing CRLF)
 */
export function buildCountCommand(table: string, query: string, options: CountOptions, maxQueryLength: number): string {
  const { queryMode = 'literal', andTerms = [], notTerms = [], filters } = options;

  const safeTable = ensureSafeIdentifier(table, 'table');
  const searchText = renderSearchText(query, queryMode, 'query');
  ensureSafeStringArray(andTerms, 'andTerms');
  ensureSafeStringArray(notTerms, 'notTerms');
  const safeFilters = normalizeFilters(filters);

  ensureQueryLengthWithinLimit(
    {
      query,
      andTerms,
      notTerms,
      filters: safeFilters,
      sortColumn: ''
    },
    maxQueryLength
  );

  const parts: string[] = ['COUNT', safeTable, ...searchText];
  appendTermsAndFilters(parts, andTerms, notTerms, safeFilters);
  return parts.join(' ');
}

/**
 * Build a `FACET` command line.
 *
 * The search text follows the column; an empty `options.query` sends none, so
 * the facet covers every row the AND/NOT/FILTER clauses leave.
 *
 * @param {string} table - Table name
 * @param {string} column - Column name to aggregate
 * @param {FacetOptions} options - Facet options
 * @param {number} maxQueryLength - Configured query length limit
 * @returns {string} Wire command (no trailing CRLF)
 */
export function buildFacetCommand(
  table: string,
  column: string,
  options: FacetOptions,
  maxQueryLength: number
): string {
  const { query = '', queryMode = 'literal', andTerms = [], notTerms = [], filters, limit = 0, offset = 0 } = options;

  const safeTable = ensureSafeIdentifier(table, 'table');
  validateFacetColumn(column);
  const searchText = query === '' ? [] : renderSearchText(query, queryMode, 'query');
  ensureSafeStringArray(andTerms, 'andTerms');
  ensureSafeStringArray(notTerms, 'notTerms');
  const safeFilters = normalizeFilters(filters);
  ensureQueryLengthWithinLimit(
    {
      query,
      andTerms,
      notTerms,
      filters: safeFilters,
      sortColumn: ''
    },
    maxQueryLength
  );

  const parts: string[] = ['FACET', safeTable, column, ...searchText];
  appendTermsAndFilters(parts, andTerms, notTerms, safeFilters);
  appendLimitOffset(parts, limit, offset);

  return parts.join(' ');
}

/**
 * Build an `AUTH <token>` command line (MygramDB v1.10+).
 *
 * The token is sent as a single token, quoted when it contains whitespace or a
 * quote character. A v1.10 server compares it in constant time and redacts it
 * from request logs.
 *
 * @param {string} token - Administrative token
 * @returns {string} Wire command (no trailing CRLF)
 * @throws {InputValidationError} When the token is empty or contains control characters
 */
export function buildAuthCommand(token: string): string {
  if (token === '') {
    throw new InputValidationError('Input for token must not be empty');
  }
  return `AUTH ${quoteCommandArgument(token, 'token')}`;
}

/**
 * Build a `GET <table> <primaryKey>` command line.
 *
 * The table name is an identifier (validated, sent unquoted); the primary
 * key is data and goes through {@link escapeQueryString} like every other
 * wire-bound value, so a key returned by `SEARCH` -- which may contain a
 * space or collide with a protocol keyword -- can always be sent back to
 * `GET` unchanged.
 *
 * @param {string} table - Table name
 * @param {string} primaryKey - Document primary key
 * @returns {string} Wire command (no trailing CRLF)
 * @throws {InputValidationError} When the primary key is empty
 */
export function buildGetCommand(table: string, primaryKey: string): string {
  const safeTable = ensureSafeIdentifier(table, 'table');
  if (primaryKey === '') {
    throw new InputValidationError('Input for primaryKey must not be empty');
  }
  return `GET ${safeTable} ${escapeQueryString(primaryKey, 'primaryKey')}`;
}

/**
 * Build a `SET <name> = <value>` runtime-variable command line (MygramDB v1.7+).
 *
 * The variable name is sent unquoted (validated as an identifier); the value
 * is quoted when it contains whitespace or quote characters.
 *
 * @param {string} name - Runtime variable name
 * @param {string} value - New value
 * @returns {string} Wire command (no trailing CRLF)
 * @throws {InputValidationError} When the name is empty/unsafe or the value
 *   contains control characters
 */
export function buildSetVariableCommand(name: string, value: string): string {
  const safeName = ensureSafeIdentifier(name, 'name');
  const safeValue = quoteCommandArgument(value, 'value');
  return `SET ${safeName} = ${safeValue}`;
}

/**
 * Build a `SHOW VARIABLES [LIKE <pattern>]` command line (MygramDB v1.7+).
 *
 * @param {string} [likePattern] - Optional MySQL-style LIKE pattern
 * @returns {string} Wire command (no trailing CRLF)
 * @throws {InputValidationError} When the pattern contains control characters
 */
export function buildShowVariablesCommand(likePattern?: string): string {
  if (likePattern === undefined || likePattern === '') {
    return 'SHOW VARIABLES';
  }
  return `SHOW VARIABLES LIKE ${quoteCommandArgument(likePattern, 'likePattern')}`;
}

/**
 * Quote a column named BY, ASC or DESC, which the server reads as a SORT
 * keyword when bare; every other identifier goes bare.
 */
function sortColumnToWire(column: string): string {
  return /^(?:BY|ASC|DESC)$/i.test(column) ? `"${column}"` : column;
}

/**
 * Build a `SYNC <table>` command line (MygramDB v1.7+).
 *
 * The server reads STATUS and STOP as SYNC subcommands, so a bare table of
 * either name is refused: `SYNC STOP` would cancel every running sync.
 *
 * @param {string} table - Table name (bare or `database.table`)
 * @returns {string} Wire command (no trailing CRLF)
 * @throws {InputValidationError} When the table name is empty/unsafe or a SYNC subcommand
 */
export function buildSyncCommand(table: string): string {
  const safeTable = ensureSafeIdentifier(table, 'table');
  if (/^(?:STATUS|STOP)$/i.test(safeTable)) {
    throw new InputValidationError(`Table name "${safeTable}" is a SYNC subcommand; qualify it as database.table`);
  }
  return `SYNC ${safeTable}`;
}

/**
 * Build a `SYNC STOP [table]` command line (MygramDB v1.7+).
 *
 * An empty/omitted table stops every in-flight sync; a named table validates
 * as an identifier and stops only that table.
 *
 * @param {string} [table] - Optional table name (bare or `database.table`)
 * @returns {string} Wire command (no trailing CRLF)
 * @throws {InputValidationError} When a non-empty table name is unsafe
 */
export function buildSyncStopCommand(table?: string): string {
  if (table === undefined || table === '') {
    return 'SYNC STOP';
  }
  return `SYNC STOP ${ensureSafeIdentifier(table, 'table')}`;
}
