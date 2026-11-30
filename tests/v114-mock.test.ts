import type * as net from 'node:net';
import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { MygramClient } from '../src/client';
import { buildCountCommand, buildFacetCommand, buildSearchCommand } from '../src/command-builder';
import { beginResponseFrame } from '../src/connection';
import { InputValidationError } from '../src/errors';
import { parseInfoResponse } from '../src/response-parser';
import type { SearchOptions } from '../src/types';

vi.mock('node:net', async () => {
  const { EventEmitter } = await vi.importActual<typeof import('node:events')>('node:events');

  class MockSocket extends EventEmitter {
    setEncoding = vi.fn();
    setTimeout = vi.fn();
    connect = vi.fn();
    write = vi.fn();
    destroy = vi.fn();
  }

  return { Socket: MockSocket };
});

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function connectedClient(): Promise<{ client: MygramClient; socket: net.Socket }> {
  const client = new MygramClient();
  const connectPromise = client.connect();
  const socket = (client as unknown as { connection: { socket: net.Socket } }).connection.socket;
  socket.emit('connect');
  await flush();
  await connectPromise;
  return { client, socket };
}

function writes(socket: net.Socket): number {
  return (socket.write as MockInstance).mock.calls.length;
}

afterEach(() => {
  vi.restoreAllMocks();
});

const NO_LIMIT = 0;

// Every string the server tokenizer splits on outside quotes, alone and mixed.
const BLANK_QUERIES = [
  '',
  ' ',
  '\t',
  '\r\n',
  '\u000b\u000c',
  '\u0085',
  '\u00a0',
  '\u1680',
  '\u2000\u200a',
  '\u2028\u2029',
  '\u202f',
  '\u205f',
  '\u3000',
  ' \u3000\t\u00a0 '
];

describe('MygramDB v1.14 match-all query mode', () => {
  it('sends SEARCH with no search-text token', () => {
    expect(
      buildSearchCommand('articles', '', { queryMode: 'matchAll', filters: { status: 'active' }, limit: 5 }, NO_LIMIT)
    ).toBe('SEARCH articles FILTER status = active LIMIT 5');
  });

  it('lists every row when no clause narrows it', () => {
    expect(buildSearchCommand('articles', '', { queryMode: 'matchAll' }, NO_LIMIT)).toBe('SEARCH articles LIMIT 1000');
  });

  it('sends AND and NOT terms before the filters, as the C++ client does', () => {
    expect(
      buildSearchCommand(
        'articles',
        '',
        { queryMode: 'matchAll', andTerms: ['alpha'], notTerms: ['beta'], filters: { status: 'active' }, limit: 0 },
        NO_LIMIT
      )
    ).toBe('SEARCH articles AND alpha NOT beta FILTER status = active');
  });

  it('keeps sorting by a column and primary-key order', () => {
    expect(buildSearchCommand('articles', '', { queryMode: 'matchAll', sortColumn: 'views' }, NO_LIMIT)).toBe(
      'SEARCH articles SORT views DESC LIMIT 1000'
    );
    expect(buildSearchCommand('articles', '', { queryMode: 'matchAll', sortDesc: false, offset: 20 }, NO_LIMIT)).toBe(
      'SEARCH articles SORT ASC LIMIT 20,1000'
    );
  });

  it('sends COUNT with no search-text token', () => {
    expect(buildCountCommand('articles', '', { queryMode: 'matchAll', filters: { status: 'active' } }, NO_LIMIT)).toBe(
      'COUNT articles FILTER status = active'
    );
    expect(buildCountCommand('articles', '', { queryMode: 'matchAll' }, NO_LIMIT)).toBe('COUNT articles');
  });

  it.each(['alpha', ' ', '\u3000'])('refuses query text %j in match-all mode', (query) => {
    expect(() => buildSearchCommand('articles', query, { queryMode: 'matchAll' }, NO_LIMIT)).toThrow(
      /must be empty in matchAll query mode/
    );
    expect(() => buildCountCommand('articles', query, { queryMode: 'matchAll' }, NO_LIMIT)).toThrow(
      InputValidationError
    );
  });

  const needsSearchText: Array<[string, SearchOptions]> = [
    ['highlight', { highlight: {} }],
    ['fuzzy', { fuzzy: 1 }],
    ['a _score sort', { sortColumn: '_score' }]
  ];

  it.each(needsSearchText)('refuses %s in match-all mode', (_name, options) => {
    expect(() => buildSearchCommand('articles', '', { ...options, queryMode: 'matchAll' }, NO_LIMIT)).toThrow(
      /HIGHLIGHT, FUZZY and SORT _score require search text/
    );
  });

  it('refuses before anything is written to the socket', async () => {
    const { client, socket } = await connectedClient();
    const before = writes(socket);
    await expect(client.searchWithHighlights('articles', '', { queryMode: 'matchAll' })).rejects.toThrow(
      InputValidationError
    );
    await expect(client.search('articles', '', { queryMode: 'matchAll', fuzzy: 2 })).rejects.toThrow(
      InputValidationError
    );
    expect(writes(socket)).toBe(before);
  });

  it('sends a match-all search through the client', async () => {
    const { client, socket } = await connectedClient();
    const pending = client.count('articles', '', {
      queryMode: 'matchAll',
      filters: [{ column: 'deleted_at', op: 'IS NULL' }]
    });
    const calls = (socket.write as MockInstance).mock.calls;
    expect(calls[calls.length - 1][0]).toBe('COUNT articles FILTER deleted_at IS NULL\r\n');
    socket.emit('data', 'OK COUNT 42\r\n');
    expect((await pending).count).toBe(42);
  });
});

describe('MygramDB v1.14 blank query refusal', () => {
  it.each(BLANK_QUERIES)('refuses %j in literal and boolean modes for SEARCH and COUNT', (query) => {
    for (const queryMode of ['literal', 'boolean'] as const) {
      expect(() => buildSearchCommand('articles', query, { queryMode }, NO_LIMIT)).toThrow(InputValidationError);
      expect(() => buildCountCommand('articles', query, { queryMode }, NO_LIMIT)).toThrow(InputValidationError);
    }
  });

  it('points at match-all mode', () => {
    expect(() => buildSearchCommand('articles', '\u3000', {}, NO_LIMIT)).toThrow(
      'Input for query must not be empty or whitespace only; use the matchAll query mode to list rows'
    );
  });

  it('treats U+200B as text, not whitespace', () => {
    expect(buildSearchCommand('articles', '\u200b', {}, NO_LIMIT)).toBe('SEARCH articles \u200b LIMIT 1000');
  });

  it('refuses before anything is written to the socket', async () => {
    const { client, socket } = await connectedClient();
    const before = writes(socket);
    await expect(client.search('articles', ' \u3000 ')).rejects.toThrow(InputValidationError);
    await expect(client.count('articles', '')).rejects.toThrow(InputValidationError);
    expect(writes(socket)).toBe(before);
  });
});

describe('MygramDB v1.14 presence filters', () => {
  it('sends IS NULL and IS NOT NULL with no value token', () => {
    expect(
      buildSearchCommand(
        'articles',
        'hello',
        {
          filters: [
            { column: 'deleted_at', op: 'IS NULL' },
            { column: 'published_at', op: 'IS NOT NULL' }
          ],
          limit: 0
        },
        NO_LIMIT
      )
    ).toBe('SEARCH articles hello FILTER deleted_at IS NULL FILTER published_at IS NOT NULL');
  });

  it('accepts the record form', () => {
    expect(buildCountCommand('articles', 'hello', { filters: { deleted_at: { op: 'IS NOT NULL' } } }, NO_LIMIT)).toBe(
      'COUNT articles hello FILTER deleted_at IS NOT NULL'
    );
  });

  it('accepts an empty value, as the C++ client does', () => {
    expect(
      buildCountCommand(
        'articles',
        'hello',
        { filters: [{ column: 'deleted_at', op: 'IS NULL', value: '' }] },
        NO_LIMIT
      )
    ).toBe('COUNT articles hello FILTER deleted_at IS NULL');
  });

  it('refuses a value', () => {
    const filters = [{ column: 'deleted_at', op: 'IS NULL', value: 'x' }] as unknown as SearchOptions['filters'];
    expect(() => buildSearchCommand('articles', 'hello', { filters }, NO_LIMIT)).toThrow(
      'Filter deleted_at: IS NULL and IS NOT NULL filters take no value'
    );
    const record = { deleted_at: { op: 'IS NOT NULL', value: 'x' } } as unknown as SearchOptions['filters'];
    expect(() => buildCountCommand('articles', 'hello', { filters: record }, NO_LIMIT)).toThrow(InputValidationError);
  });

  it('counts only the column name toward the query length', () => {
    const options: SearchOptions = { filters: [{ column: 'deleted_at', op: 'IS NULL' }] };
    expect(() => buildSearchCommand('articles', 'hello', options, 'hello'.length + 'deleted_at'.length)).not.toThrow();
    expect(() => buildSearchCommand('articles', 'hello', options, 'hello'.length + 'deleted_at'.length - 1)).toThrow(
      InputValidationError
    );
  });

  it('frames a highlighted reply after IS NOT NULL', () => {
    expect(
      beginResponseFrame('SEARCH articles hello FILTER deleted_at IS NOT NULL HIGHLIGHT LIMIT 10', false).highlight
    ).toBe(true);
    expect(beginResponseFrame('SEARCH articles hello FILTER deleted_at is null HIGHLIGHT', false).highlight).toBe(true);
    expect(beginResponseFrame('SEARCH articles hello FILTER deleted_at IS NOT NULL LIMIT 10', false).highlight).toBe(
      false
    );
  });
});

describe('MygramDB v1.14 FACET search text', () => {
  it('sends the search text after the column with no keyword', () => {
    expect(buildFacetCommand('articles', 'tag', { query: 'machine learning' }, NO_LIMIT)).toBe(
      'FACET articles tag "machine learning"'
    );
    expect(buildFacetCommand('articles', 'tag', { query: 'a OR b', queryMode: 'boolean' }, NO_LIMIT)).toBe(
      'FACET articles tag a OR b'
    );
  });

  it('sends AND, NOT and FILTER without search text', () => {
    expect(
      buildFacetCommand(
        'articles',
        'tag',
        { andTerms: ['alpha'], notTerms: ['beta'], filters: [{ column: 'deleted_at', op: 'IS NULL' }], limit: 5 },
        NO_LIMIT
      )
    ).toBe('FACET articles tag AND alpha NOT beta FILTER deleted_at IS NULL LIMIT 5');
    expect(
      buildFacetCommand('articles', 'tag', { queryMode: 'matchAll', filters: { status: 'active' } }, NO_LIMIT)
    ).toBe('FACET articles tag FILTER status = active');
  });

  it.each([' ', '\u3000'])('refuses whitespace-only search text %j', (query) => {
    expect(() => buildFacetCommand('articles', 'tag', { query }, NO_LIMIT)).toThrow(InputValidationError);
  });

  it('refuses search text in match-all mode', () => {
    expect(() => buildFacetCommand('articles', 'tag', { query: 'alpha', queryMode: 'matchAll' }, NO_LIMIT)).toThrow(
      InputValidationError
    );
  });
});

describe('MygramDB v1.13 readiness reason', () => {
  it('reads readiness_reason from INFO', () => {
    const info = parseInfoResponse(
      [
        'OK INFO',
        '# Server',
        'version: 1.13.0',
        'readiness: not_ready',
        'readiness_reason: Initial load is in progress',
        'END'
      ].join('\n')
    );
    expect(info.ready).toBe(false);
    expect(info.readinessReason).toBe('Initial load is in progress');
  });

  it('leaves it undefined when the server is ready or predates it', () => {
    const info = parseInfoResponse(['OK INFO', '# Server', 'version: 1.13.0', 'readiness: ready', 'END'].join('\n'));
    expect(info.ready).toBe(true);
    expect(info.readinessReason).toBeUndefined();
  });
});
