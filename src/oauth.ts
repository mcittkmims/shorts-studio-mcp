import { execFile } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

export type PkcePair = {
  verifier: string;
  challenge: string;
  state: string;
};

export function createPkce(challengeEncoding: "base64url" | "hex" = "base64url"): PkcePair {
  // 48 bytes base64url = 64 unreserved chars (within TikTok's 43..128 and RFC 7636 limits)
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest(challengeEncoding);
  const state = crypto.randomBytes(16).toString("hex");
  return { verifier, challenge, state };
}

export function openBrowser(url: string): Promise<void> {
  return new Promise((resolve) => {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    execFile(cmd, args, () => resolve());
  });
}

export type LoopbackResult = {
  code: string;
  state: string;
  query: Record<string, string>;
};

export type LoopbackServer = {
  redirectUri: string;
  waitForCode: (expectedState: string, timeoutMs?: number) => Promise<LoopbackResult>;
  close: () => void;
};

export async function startLoopbackCallback(
  redirectUriHint?: string,
  defaultPath = "/oauth2callback",
  providerName = "Shorts Studio",
): Promise<LoopbackServer> {
  let host = "127.0.0.1";
  let port = 0;
  let callbackPath = defaultPath;

  if (redirectUriHint) {
    const u = new URL(redirectUriHint);
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") {
      throw new Error(`Loopback OAuth requires a localhost/127.0.0.1 redirect URI, got: ${redirectUriHint}`);
    }
    host = u.hostname === "localhost" ? "127.0.0.1" : u.hostname;
    port = u.port ? Number(u.port) : 80;
    callbackPath = u.pathname || defaultPath;
  }

  let resolveCode: ((res: LoopbackResult) => void) | null = null;
  let rejectCode: ((err: Error) => void) | null = null;
  let expectedStateGlobal = "";

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://${host}:${port || 80}`);
    if (reqUrl.pathname !== callbackPath) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    const query: Record<string, string> = {};
    reqUrl.searchParams.forEach((v, k) => {
      query[k] = v;
    });

    if (query.error) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<h2>${providerName} authorization failed</h2><p>${query.error}: ${query.error_description ?? ""}</p>`);
      rejectCode?.(new Error(`${providerName} OAuth error: ${query.error} (${query.error_description ?? ""})`));
      return;
    }

    if (!query.code) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h2>Missing authorization code</h2>");
      return;
    }

    if (expectedStateGlobal && query.state !== expectedStateGlobal) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h2>State mismatch — possible CSRF</h2>");
      rejectCode?.(new Error(`${providerName} OAuth state mismatch`));
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><html><body style="font-family:-apple-system,sans-serif;text-align:center;padding:60px;background:#0f172a;color:#f8fafc;">` +
        `<h1>${providerName} Connected</h1><p>Shorts Studio MCP received your token securely. You can close this tab.</p>` +
        `</body></html>`,
    );
    resolveCode?.({ code: query.code, state: query.state ?? "", query });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const finalHost = redirectUriHint ? new URL(redirectUriHint).hostname : "127.0.0.1";
  const redirectUri = `http://${finalHost}:${addr.port}${callbackPath}`;

  return {
    redirectUri,
    waitForCode: (expectedState: string, timeoutMs = 180_000) => {
      expectedStateGlobal = expectedState;
      return new Promise<LoopbackResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          server.close();
          reject(new Error(`${providerName} OAuth timed out after ${Math.round(timeoutMs / 1000)}s waiting for browser consent.`));
        }, timeoutMs);
        resolveCode = (result) => {
          clearTimeout(timer);
          setTimeout(() => server.close(), 300);
          resolve(result);
        };
        rejectCode = (err) => {
          clearTimeout(timer);
          setTimeout(() => server.close(), 300);
          reject(err);
        };
      });
    },
    close: () => {
      try {
        server.close();
      } catch { /* ignore */ }
    },
  };
}
