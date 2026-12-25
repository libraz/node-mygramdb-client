import * as net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { MygramClient } from '../src/client';
import { buildSearchCommand, buildSyncCommand } from '../src/command-builder';
import { beginResponseFrame } from '../src/connection';
import { InputValidationError, TimeoutError } from '../src/errors';
import { NativeMygramClient } from '../src/native-client';
import { tryLoadNative } from '../src/native-loader';
import { convertSearchExpression } from '../src/search-expression';

const servers: net.Server[] = [];

/** Server that echoes each command as `OK <command>`, late when it starts with SLOW. */
async function echoServer(delayMs: number): Promise<{ port: number; connections: () => number }> {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    let buffer = '';
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let end = buffer.indexOf('\r\n');
      while (end !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        setTimeout(() => socket.writable && socket.write(`OK ${line}\r\n`), line.startsWith('SLOW') ? delayMs : 0);
        end = buffer.indexOf('\r\n');
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as net.AddressInfo).port, connections: () => connections };
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

describe('a command that ends without its whole reply', () => {
  it('closes the connection, so a queued command never reads the late reply', async () => {
    const server = await echoServer(200);
    const client = new MygramClient({ host: '127.0.0.1', port: server.port, timeout: 100, autoReconnect: true });
    await client.connect();
    const slow = client.sendCommand('SLOW');
    const next = client.sendCommand('NEXT');
    await expect(slow).rejects.toThrow(TimeoutError);
    await expect(next).resolves.toBe('OK NEXT');
    expect(server.connections()).toBe(2);
    client.disconnect();
  });

  it('refuses the queue when auto-reconnect is off, and can connect again', async () => {
    const server = await echoServer(200);
    const client = new MygramClient({ host: '127.0.0.1', port: server.port, timeout: 100 });
    await client.connect();
    const slow = client.sendCommand('SLOW');
    const next = client.sendCommand('NEXT');
    next.catch(() => {});
    await expect(slow).rejects.toThrow(TimeoutError);
    await expect(next).rejects.toThrow('Not connected');
    expect(client.isConnected()).toBe(false);
    await client.connect();
    await expect(client.sendCommand('AGAIN')).resolves.toBe('OK AGAIN');
    client.disconnect();
  });

  it('lets a long operation outlast the socket idle timeout', async () => {
    const server = await echoServer(300);
    const client = new MygramClient({ host: '127.0.0.1', port: server.port, timeout: 100 });
    await client.connect();
    const { connection } = client as unknown as {
      connection: { sendCommand(command: string, timeout: number): Promise<string> };
    };
    await expect(connection.sendCommand('SLOW', 2000)).resolves.toBe('OK SLOW');
    client.disconnect();
  });

  // The addon blocks the event loop, so the server accepts through its backlog
  // and never gets to answer.
  const native = tryLoadNative();
  it.skipIf(native === null)('closes the native connection too', async () => {
    const server = await echoServer(0);
    const client = new NativeMygramClient(native as never, { host: '127.0.0.1', port: server.port, timeout: 100 });
    await client.connect();
    expect(client.isConnected()).toBe(true);
    await expect(client.sendCommand('SLOW')).rejects.toThrow();
    expect(client.isConnected()).toBe(false);
    await client.connect();
    expect(client.isConnected()).toBe(true);
    client.disconnect();
  });
});

describe('response framing of HIGHLIGHT', () => {
  it.each([
    ['SEARCH t k FILTER a IS NOT NULL HIGHLIGHT', true],
    ['SEARCH t k SORT "by" ASC HIGHLIGHT', true],
    ['SEARCH t k SORT "desc" DESC HIGHLIGHT', true],
    ['SEARCH t k SORT BY a DESC HIGHLIGHT', true],
    ['SEARCH t k SORT DESC HIGHLIGHT', true],
    ['SEARCH t k AND main() NOT x HIGHLIGHT', true],
    ['SEARCH t k AND main() NOT HIGHLIGHT', false],
    ['SEARCH t k AND (a OR b) HIGHLIGHT', true]
  ])('%s', (command, highlight) => {
    expect(beginResponseFrame(command, false).highlight).toBe(highlight);
  });
});

describe('names the server reads as keywords', () => {
  it.each([
    ['by', 'SORT "by" DESC'],
    ['ASC', 'SORT "ASC" DESC'],
    ['Desc', 'SORT "Desc" DESC'],
    ['byte', 'SORT byte DESC']
  ])('sorts by a column named %s', (sortColumn, clause) => {
    expect(buildSearchCommand('t', 'k', { sortColumn }, 1000)).toContain(clause);
  });

  it.each(['STATUS', 'stop'])('refuses to sync a table named %s', (table) => {
    expect(() => buildSyncCommand(table)).toThrow(InputValidationError);
    expect(buildSyncCommand(`app.${table}`)).toBe(`SYNC app.${table}`);
  });
});

describe('prefixes in an expression with a top-level OR', () => {
  it.each([
    ['+a OR b', '(a OR b)'],
    ['-a OR b', '(NOT a OR b)'],
    ['-(a b) OR c', '(NOT (a b) OR c)'],
    ['a OR b -c', '(a OR b NOT c)']
  ])('%s', (expression, expected) => {
    expect(convertSearchExpression(expression)).toBe(expected);
  });

  it.each(['a - OR b', 'a OR b -', 'a OR b +', '+ OR a', 'a OR -b'])('refuses %s', (expression) => {
    expect(() => convertSearchExpression(expression)).toThrow();
  });
});
