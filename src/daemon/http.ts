/** Small helpers for the daemon's local HTTP interface. */
import http from "node:http";

const MAX_BODY = 1024 * 1024;

/** How long the caller will wait for an answer: from `urd hook --deadline`, the hook URL, or the old 30-second default. */
export function deadlineOf(body: unknown, url: URL): number | undefined {
  const fromBody = Number((body as { urd_deadline_ms?: unknown } | null)?.urd_deadline_ms);
  if (Number.isFinite(fromBody) && fromBody > 0) return fromBody;
  const fromUrl = Number(url.searchParams.get("deadline"));
  if (Number.isFinite(fromUrl) && fromUrl > 0) return fromUrl * 1000 - 3000;
  return undefined;
}

export function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("request too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Answer. Returns true, so a route can say it answered. */
export function send(res: http.ServerResponse, status: number, body: object): true {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
  return true;
}
