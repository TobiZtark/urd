import http from "node:http";
import { DEFAULT_PORT } from "./paths.js";

/** How to reach the daemon: a Unix socket (production) or a local TCP port (development). */
export interface Endpoint {
  socket?: string;
  port: number;
}

export function endpointFrom(args: string[]): Endpoint {
  const i = args.indexOf("--socket");
  const socket = i >= 0 ? args[i + 1] : process.env.URD_SOCKET;
  const j = args.indexOf("--port");
  const port = Number(j >= 0 ? args[j + 1] : process.env.URD_PORT ?? DEFAULT_PORT);
  return { socket: socket || undefined, port };
}

export function describe(ep: Endpoint): string {
  return ep.socket ? ep.socket : `port ${ep.port}`;
}

export function request(
  ep: Endpoint,
  method: "GET" | "POST",
  urlPath: string,
  body?: string,
  timeoutMs = 25_000,
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        method,
        path: urlPath,
        ...(ep.socket ? { socketPath: ep.socket } : { host: "127.0.0.1", port: ep.port }),
        headers: {
          host: "localhost",
          "content-type": "application/json",
          ...(body !== undefined ? { "content-length": Buffer.byteLength(body) } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} });
          } catch {
            reject(new Error(`unreadable answer from Urd: ${text.slice(0, 200)}`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("Urd did not answer in time")));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
