import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { existsSync, unlinkSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { platform } from 'node:os';

// Plan §3.2: the socket survives only as the CLI<->daemon control channel
// (status/stop/attach/logs) -- it is explicitly NOT used to decide group
// ownership (src/ownership/lock.ts's SQLite exclusive lock is the only
// thing that decides that). One JSON object per line, newline-delimited,
// request/response, one request per connection -- deliberately minimal;
// this is a control channel for a handful of infrequent human-triggered
// commands, not a data-plane protocol.

export type ControlRequest = { command: string; [key: string]: unknown };
export type ControlResponse = { ok: true; [key: string]: unknown } | { ok: false; error: string };

export type ControlHandler = (req: ControlRequest) => Promise<ControlResponse> | ControlResponse;

export interface ControlServer {
  close(): Promise<void>;
}

function readOneLine(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        cleanup();
        resolve(buf.slice(0, nl));
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onEnd = () => {
      cleanup();
      resolve(buf);
    };
    function cleanup() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('end', onEnd);
    }
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('end', onEnd);
  });
}

// A stale socket file left by a crashed daemon (no `unlink` on the way
// out, since a crash gives no chance to run cleanup code) would otherwise
// make every future `listen()` fail EADDRINUSE forever. Unlike the
// superseded ownership-socket design (plan §3.2's rev5, which had a real
// unlink-then-bind race between concurrent RECOVERERS), this file is not
// an ownership proof -- the SQLite lock already decided that before this
// server is ever started, so there is no concurrent-recovery race to
// worry about here: only the single process that already holds the
// exclusive lock ever calls this.
export function startControlServer(socketPath: string, handler: ControlHandler): Promise<ControlServer> {
  // Review finding ("the control socket directory/socket lacks explicit
  // 0700/0600 permissions despite carrying approval, rejection, and stop
  // commands"): this channel can approve a supervised gate, dispute a
  // verdict (which durably demotes a run to shadow), or stop a group
  // outright -- on a genuinely shared multi-user machine, relying on the
  // OS temp dir's own default permissions (often world-readable/
  // traversable) would let another local user reach it. 0700 on the
  // containing directory (only the owner can even list/enter it) plus
  // 0600 on the socket file itself (belt and suspenders -- directory
  // traversal is the real gate on most platforms, but the file mode is
  // cheap and correct to set too) is the same discipline a `~/.ssh`
  // directory already needs. Windows has no POSIX mode bits to set here
  // (named pipes use ACLs instead, out of scope per this program's
  // standing "Windows unverified" note) -- chmod is skipped there rather
  // than attempted and silently failing.
  mkdirSync(dirname(socketPath), { recursive: true });
  if (platform() !== 'win32') chmodSync(dirname(socketPath), 0o700);
  if (existsSync(socketPath)) {
    unlinkSync(socketPath);
  }
  return new Promise((resolve, reject) => {
    const server: Server = createServer((socket) => {
      readOneLine(socket)
        .then(async (line) => {
          if (!line.trim()) {
            socket.end();
            return;
          }
          let req: ControlRequest;
          try {
            req = JSON.parse(line);
          } catch {
            socket.end(JSON.stringify({ ok: false, error: 'malformed JSON request' }) + '\n');
            return;
          }
          let res: ControlResponse;
          try {
            res = await handler(req);
          } catch (err) {
            res = { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          socket.end(JSON.stringify(res) + '\n');
        })
        .catch(() => {
          /* client disconnected mid-request; nothing to respond to */
        });
    });
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      if (platform() !== 'win32') chmodSync(socketPath, 0o600);
      resolve({
        close: () =>
          new Promise<void>((res) => {
            server.close(() => {
              if (existsSync(socketPath)) {
                try {
                  unlinkSync(socketPath);
                } catch {
                  /* already gone */
                }
              }
              res();
            });
          }),
      });
    });
  });
}

export function sendControlCommand(socketPath: string, req: ControlRequest, timeoutMs = 5000): Promise<ControlResponse> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`control socket request timed out after ${timeoutMs}ms: ${req.command}`));
    }, timeoutMs);
    socket.once('connect', () => {
      // Keep the connection open for the response. `socket.end()` sends a
      // FIN immediately after the request; with Node's default
      // allowHalfOpen=false the server side can then auto-close before an
      // asynchronous handler has time to write its reply. Fast handlers
      // masked this until multi-group dispatch introduced a deliberately
      // delayed real-socket test.
      socket.write(JSON.stringify(req) + '\n');
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    readOneLine(socket)
      .then((line) => {
        clearTimeout(timer);
        if (!line.trim()) {
          reject(new Error('control socket closed without a response'));
          return;
        }
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(err);
        }
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}
