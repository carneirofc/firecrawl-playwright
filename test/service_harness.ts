import { ChildProcess, spawn } from 'node:child_process';
import dgram from 'node:dgram';
import http, { IncomingMessage, RequestListener } from 'node:http';
import net, { AddressInfo, Socket } from 'node:net';
import path from 'node:path';

export const TARGET_SITE = 'http://8.8.8.8:81';
export const THIRD_PARTY_SITE = 'http://8.8.4.4:81';

type ScrapeResult = {
  httpStatus: number;
  body: Record<string, unknown>;
  raw: string;
};

const listen = async (server: net.Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

export const startFakeInternet = async (handler: RequestListener) => {
  const server = http.createServer(handler);
  server.on('connect', (_req: IncomingMessage, socket: Socket) => {
    socket.on('error', () => socket.destroy());
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    server.emit('connection', socket);
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
};

export const startInternalCanary = async () => {
  let tcpConnections = 0;
  let udpPackets = 0;
  const tcp = net.createServer((socket) => {
    tcpConnections++;
    socket.on('error', () => socket.destroy());
    socket.end('HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nCANARY');
  });
  const port = await listen(tcp);
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => udpPackets++);
  await new Promise<void>((resolve) => udp.bind(port, '0.0.0.0', resolve));
  return {
    port,
    tcpConnections: () => tcpConnections,
    udpPackets: () => udpPackets,
    close: () => {
      tcp.close();
      udp.close();
    },
  };
};

const freePort = async (): Promise<number> => {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

const waitUntilHealthy = async (origin: string, child: ChildProcess) => {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Service exited with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(`${origin}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Service did not become healthy');
};

export const startService = async (env: Record<string, string>) => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let logs = '';
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(__dirname, '..', 'api.ts')],
    {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, HEADLESS: 'true', PORT: String(port), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stdout.on('data', (chunk) => (logs += chunk));
  child.stderr.on('data', (chunk) => (logs += chunk));
  const stop = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGINT');
    const forceKill = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(forceKill);
  };
  try {
    await waitUntilHealthy(origin, child);
  } catch (error) {
    await stop();
    throw new Error(`${(error as Error).message}\n${logs}`);
  }

  const post = async (
    body: string,
    signal?: AbortSignal,
  ): Promise<ScrapeResult> => {
    const response = await fetch(`${origin}/scrape`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal,
    });
    const raw = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(raw);
    } catch {}
    return { httpStatus: response.status, body: parsed, raw };
  };

  return {
    logs: () => logs,
    post,
    scrape: (body: Record<string, unknown>, signal?: AbortSignal) =>
      post(JSON.stringify(body), signal),
    health: async () =>
      (await (await fetch(`${origin}/health`)).json()) as {
        activePages: number;
        queuedScrapes?: number;
      },
    stop,
  };
};
