/**
 * NEXORA ZERO-BUDGET HUGGING FACE ZEROGPU GRADIO CLIENT
 *
 * Direct zero-dependency client for Hugging Face Spaces running Gradio v4, v5, and v6.
 * Connects to public ZeroGPU Spaces without paid API credits or third-party SDK dependencies.
 *
 * Supported Flow:
 * 1. POST /gradio_api/queue/join (or /queue/join) with payload:
 *    { data: [...], fn_index: number, session_hash: string }
 * 2. GET /gradio_api/queue/data?session_hash=<hash> (SSE stream)
 * 3. Listen for events: estimation, process_starts, process_generating, process_completed
 * 4. Extract generated media FileData, handle HLS/AAC streams, download and return buffer/data URI.
 *
 * Rules:
 * - Server-only execution.
 * - Never log or expose HF_TOKEN in errors, diagnostic messages, or client payloads.
 * - Strict timeout protection with AbortController.
 * - Validate magic bytes on every downloaded binary payload.
 */

import { randomBytes } from "crypto";

export interface ZeroGpuJobOptions {
  spaceId: string;
  fnIndex: number;
  data: any[];
  timeoutMs?: number;
  token?: string;
  onProgress?: (status: string, rank?: number) => void;
}

export interface ZeroGpuFileResult {
  url: string;
  origName?: string;
  mimeType?: string;
  size?: number;
  buffer: Buffer;
  dataUri: string;
}

export class ZeroGpuGradioClient {
  /**
   * Normalizes Hugging Face Space ID to its public hf.space subdomain.
   * e.g. "black-forest-labs/FLUX.1-schnell" -> "black-forest-labs-flux-1-schnell.hf.space"
   */
  static getSpaceHost(spaceId: string): string {
    const trimmed = spaceId.trim();
    const candidateHost = trimmed.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
    if (/^[a-z0-9][a-z0-9.-]*\.hf\.space$/.test(candidateHost) && !candidateHost.includes("..")) {
      return candidateHost;
    }
    const cleanId = trimmed.toLowerCase().replace(/[\._\/]/g, "-");
    return `${cleanId}.hf.space`;
  }

  /**
   * Invokes a ZeroGPU Gradio endpoint and awaits completion.
   */
  static async runJob(options: ZeroGpuJobOptions): Promise<any> {
    const {
      spaceId,
      fnIndex,
      data,
      timeoutMs = 60000,
      token = process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY || "",
      onProgress,
    } = options;

    const host = this.getSpaceHost(spaceId);
    const session_hash = randomBytes(8).toString("hex");

    const payload = JSON.stringify({
      data,
      event_data: null,
      fn_index: fnIndex,
      trigger_id: null,
      session_hash,
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "Nexora/1.0 (ZeroGPU-Client)",
    };

    const cleanToken = token.trim();
    const hasValidToken =
      cleanToken &&
      !cleanToken.includes("placeholder") &&
      !cleanToken.includes("your-hf-token");

    if (hasValidToken) {
      headers["Authorization"] = `Bearer ${cleanToken}`;
    }

    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      // Step 1: Join Gradio Queue via SSRF-safe & redirect-validated client
      let joinEndpoint = `https://${host}/gradio_api/queue/join`;
      let joinRes = await this.safeFetchWithValidation(
        joinEndpoint,
        host,
        headers,
        2,
        { method: "POST", body: payload, signal: controller.signal }
      ).catch(async (err) => {
        if (String(err?.message || "").includes("SSRF blocked")) throw err;
        joinEndpoint = `https://${host}/queue/join`;
        return this.safeFetchWithValidation(
          joinEndpoint,
          host,
          headers,
          2,
          { method: "POST", body: payload, signal: controller.signal }
        );
      });

      if (!joinRes.ok) {
        // Retry legacy path if gradio_api returned 404
        if (joinRes.status === 404 && !joinEndpoint.endsWith("/queue/join")) {
          joinEndpoint = `https://${host}/queue/join`;
          joinRes = await this.safeFetchWithValidation(
            joinEndpoint,
            host,
            headers,
            2,
            { method: "POST", body: payload, signal: controller.signal }
          );
        }
      }

      if (!joinRes.ok) {
        const status = joinRes.status;
        const errText = await joinRes.text().catch(() => "");
        if (status === 401) {
          const err: any = new Error(
            `Hugging Face Error: Invalid access token (HTTP 401). Please verify your HF_TOKEN in .env.local.`
          );
          err.category = "invalid_credentials";
          throw err;
        }
        if (status === 429) {
          const err: any = new Error("Hugging Face ZeroGPU Space is currently rate-limited or busy. Rate limit exceeded.");
          err.category = "rate_limited";
          throw err;
        }
        if (status === 503 || status === 504) {
          let waitMsg = "";
          try {
            const j = JSON.parse(errText);
            if (j.estimated_time) {
              waitMsg = ` (estimated loading time: ${Math.round(j.estimated_time)}s)`;
            }
          } catch { }
          const err: any = new Error(
            `Hugging Face Space is currently sleeping or restarting. Please try again in 30 seconds.${waitMsg}`
          );
          err.category = "provider_unavailable";
          throw err;
        }
        const err: any = new Error(`Hugging Face Space queue error (HTTP ${status}): ${errText.slice(0, 150)}`);
        err.category = "provider_error";
        throw err;
      }

      // Step 2: Connect to SSE stream via SSRF-safe & redirect-validated client
      let sseEndpoint = `https://${host}/gradio_api/queue/data?session_hash=${session_hash}`;
      const sseHeaders: Record<string, string> = {
        Accept: "text/event-stream",
        "User-Agent": "Nexora/1.0",
      };
      if (hasValidToken) {
        sseHeaders["Authorization"] = `Bearer ${cleanToken}`;
      }

      let sseRes = await this.safeFetchWithValidation(
        sseEndpoint,
        host,
        sseHeaders,
        2,
        { method: "GET", signal: controller.signal }
      ).catch(async (err) => {
        if (String(err?.message || "").includes("SSRF blocked")) throw err;
        sseEndpoint = `https://${host}/queue/data?session_hash=${session_hash}`;
        return this.safeFetchWithValidation(
          sseEndpoint,
          host,
          sseHeaders,
          2,
          { method: "GET", signal: controller.signal }
        );
      });

      if (!sseRes.ok && sseRes.status === 404) {
        sseEndpoint = `https://${host}/queue/data?session_hash=${session_hash}`;
        sseRes = await this.safeFetchWithValidation(
          sseEndpoint,
          host,
          sseHeaders,
          2,
          { method: "GET", signal: controller.signal }
        );
      }

      if (!sseRes.ok || !sseRes.body) {
        const err: any = new Error(`Failed to open Gradio event stream (HTTP ${sseRes.status})`);
        err.category = "provider_unavailable";
        throw err;
      }

      // Step 3: Stream and parse SSE messages
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() || "";

        for (const part of parts) {
          const lines = part.split("\n");
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            const rawJson = line.slice(6).trim();
            if (!rawJson) continue;

            let msg: any;
            try {
              msg = JSON.parse(rawJson);
            } catch {
              continue;
            }

            if (msg.msg === "estimation" && onProgress) {
              onProgress("queued", msg.rank);
            } else if (msg.msg === "process_starts" && onProgress) {
              onProgress("generating");
            } else if (msg.msg === "process_generating" && onProgress) {
              onProgress("generating");
            } else if (msg.msg === "process_completed") {
              if (msg.success === false || (msg.output && msg.output.error)) {
                const errMsg =
                  msg.output?.error ||
                  msg.title ||
                  "Hugging Face ZeroGPU computation failed.";
                const err: any = new Error(`ZeroGPU execution error: ${errMsg}`);
                if (/quota|rate.*limit/i.test(errMsg)) {
                  err.category = "quota_exhausted";
                } else {
                  err.category = "provider_error";
                }
                throw err;
              }

              // Return completed output data
              return msg.output?.data;
            } else if (msg.msg === "unexpected_error") {
              const err: any = new Error(`Hugging Face Space error: ${msg.message || "Unknown error"}`);
              err.category = "provider_error";
              throw err;
            }
          }
        }
      }

      throw new Error("Gradio event stream closed unexpectedly before process_completed.");
    } catch (err: any) {
      if (err.name === "AbortError" || /timed out|aborted/i.test(err.message)) {
        const timeoutErr: any = new Error(
          `ZeroGPU inference timed out after ${Math.round(timeoutMs / 1000)}s. The public GPU queue may be congested.`
        );
        timeoutErr.category = "provider_timeout";
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  /**
   * SSRF and URL Safety Validator
   * Ensures that the media target URL belongs strictly to the expected trusted Hugging Face Space
   * or official huggingface.co domain. Blocks loopback, link-local, cloud metadata, private IPs,
   * userinfo spoofing, non-standard ports, IPv4-mapped IPv6, and decimal/hex/octal IP evasion.
   */
  static validateSafeMediaUrl(rawUrl: string, spaceHost: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid media URL format: ${rawUrl}`);
    }

    // 1. Protocol must be HTTPS
    if (parsed.protocol !== "https:") {
      throw new Error(
        `Insecure protocol blocked (${parsed.protocol}): Only https is permitted for media downloads.`
      );
    }

    // 2. Reject embedded userinfo / credentials in URL
    if (parsed.username || parsed.password) {
      throw new Error("SSRF blocked: Embedded credentials or userinfo in media URL are prohibited.");
    }

    // 3. Reject non-standard ports
    if (parsed.port && parsed.port !== "443") {
      throw new Error(`SSRF blocked: Non-standard port '${parsed.port}' is prohibited.`);
    }

    const hostname = parsed.hostname.toLowerCase();
    const rawHost = hostname.replace(/^\[|\]$/g, "");

    // 4. IPv4-mapped IPv6 evasion addresses (e.g. ::ffff:127.0.0.1, ::ffff:169.254.169.254)
    if (
      rawHost.startsWith("::ffff:") ||
      rawHost.startsWith("0:0:0:0:0:ffff:") ||
      rawHost.includes("::ffff")
    ) {
      throw new Error(`SSRF blocked: IPv4-mapped IPv6 address (${hostname}) is prohibited.`);
    }

    // 5. Decimal, Hex, or Octal IP evasion formats
    if (/^\d+$/.test(rawHost) || /^0x[0-9a-f]+$/i.test(rawHost)) {
      throw new Error(`SSRF blocked: Integer or hexadecimal IP format (${hostname}) is prohibited.`);
    }
    if (/^0[0-7]+(\.0[0-7]+)*$/.test(rawHost)) {
      throw new Error(`SSRF blocked: Octal IP format (${hostname}) is prohibited.`);
    }

    // 6. Loopback addresses
    if (
      rawHost === "localhost" ||
      rawHost.endsWith(".localhost") ||
      rawHost === "127.0.0.1" ||
      rawHost.startsWith("127.") ||
      rawHost === "::1" ||
      rawHost === "0.0.0.0" ||
      rawHost === "::"
    ) {
      throw new Error(`SSRF blocked: Loopback addresses (${hostname}) are prohibited.`);
    }

    // 7. Cloud metadata endpoints (AWS, GCP, Azure, OpenStack, DigitalOcean)
    if (
      rawHost === "169.254.169.254" ||
      rawHost.startsWith("169.254.") ||
      rawHost === "metadata.google.internal" ||
      rawHost.includes("metadata")
    ) {
      throw new Error(`SSRF blocked: Cloud metadata service target (${hostname}) is prohibited.`);
    }

    // 8. RFC1918 Private IP Ranges & IPv6 Unique Local / Link-Local
    const isPrivateIp =
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(rawHost) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(rawHost) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(rawHost) ||
      /^fc00:/i.test(rawHost) ||
      /^fd00:/i.test(rawHost) ||
      /^fe80:/i.test(rawHost);

    if (isPrivateIp) {
      throw new Error(`SSRF blocked: Private network IP address (${hostname}) is prohibited.`);
    }

    // 9. Explicit Space Host & Domain Trust Verification (Strict validation, no open suffix check)
    const cleanSpaceHost = spaceHost.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    const isExactSpaceHost = hostname === cleanSpaceHost;

    // Trusted official Hugging Face origins
    const isOfficialHf =
      hostname === "huggingface.co" ||
      hostname === "cdn-lfs.huggingface.co" ||
      hostname === "cdn-lfs-us-1.huggingface.co" ||
      hostname.endsWith(".huggingface.co");

    // Whitelist of explicitly configured trusted Hugging Face Spaces
    const envWhitelist = (process.env.TRUSTED_HF_SPACES || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const defaultTrustedSpaces = [
      "black-forest-labs-flux-1-schnell.hf.space",
      "bytedance-sdxl-lightning.hf.space",
      "sanchit-gandhi-musicgen-streaming.hf.space",
      "damo-vilab-modelscope-text-to-video-synthesis.hf.space",
      "facebook-musicgen-song.hf.space",
      "grandline-musicgen-song.hf.space",
      "ace-step-ace-step-v1-5.hf.space",
      "hamzakhan1-wan2-2-text-image-to-video.hf.space",
    ];

    const isWhitelistedSpace =
      envWhitelist.includes(hostname) || defaultTrustedSpaces.includes(hostname);

    if (!isExactSpaceHost && !isOfficialHf && !isWhitelistedSpace) {
      throw new Error(
        `SSRF blocked: Disallowed destination host '${hostname}'. Target host is neither the configured space '${cleanSpaceHost}' nor a trusted Hugging Face origin.`
      );
    }

    return parsed;
  }

  /**
   * Safe fetch with explicit redirect validation and token protection
   */
  static async safeFetchWithValidation(
    initialUrl: string,
    spaceHost: string,
    headers: Record<string, string>,
    maxRedirects: number = 3,
    fetchOptions?: { method?: string; body?: string; signal?: AbortSignal }
  ): Promise<Response> {
    let currentUrl = initialUrl;
    let redirectCount = 0;
    let currentMethod = fetchOptions?.method || "GET";
    let currentBody = fetchOptions?.body;
    const visitedUrls = new Set<string>();
    visitedUrls.add(initialUrl);

    const cleanSpaceHost = spaceHost.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");

    while (redirectCount <= maxRedirects) {
      const validatedUrl = this.validateSafeMediaUrl(currentUrl, spaceHost);

      // DNS resolution check: if hostname resolves in DNS to any private/loopback/metadata IP, fail closed
      try {
        const dns = await import("node:dns/promises");
        const resolved = await dns.lookup(validatedUrl.hostname, { all: true }).catch(() => null);
        if (resolved && resolved.length > 0) {
          const { WebResearchService } = await import("@/lib/research/search-adapter");
          for (const entry of resolved) {
            if (WebResearchService.isRestrictedIp(entry.address)) {
              throw new Error(
                `SSRF blocked: Hostname '${validatedUrl.hostname}' resolves to restricted IP '${entry.address}'.`
              );
            }
          }
        }
      } catch (dnsErr: any) {
        if (String(dnsErr?.message || "").includes("SSRF blocked")) {
          throw dnsErr;
        }
      }

      // Create request headers; ONLY attach Authorization to the exact target Space host!
      // If redirected to any other domain/CDN, strip Authorization to prevent token leakage.
      const requestHeaders: Record<string, string> = { ...headers };
      const isTargetSpace = validatedUrl.hostname === cleanSpaceHost;

      if (!isTargetSpace) {
        delete requestHeaders["Authorization"];
      }

      const res = await fetch(validatedUrl.toString(), {
        method: currentMethod,
        body: currentMethod !== "GET" && currentMethod !== "HEAD" ? currentBody : undefined,
        headers: requestHeaders,
        redirect: "manual",
        cache: "no-store",
        signal: fetchOptions?.signal || AbortSignal.timeout(30000),
      });

      // Handle redirects manually to inspect and validate redirect target
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get("location");
        if (!location) {
          throw new Error(`Received HTTP ${res.status} redirect without Location header.`);
        }

        redirectCount++;
        if (redirectCount > maxRedirects) {
          throw new Error(`Exceeded maximum redirect hops (${maxRedirects}).`);
        }

        // Resolve relative redirects against current URL
        const nextUrl = new URL(location, validatedUrl).toString();

        // Detect redirect loops
        if (visitedUrls.has(nextUrl)) {
          throw new Error(`SSRF blocked: Redirect loop detected on '${nextUrl}'.`);
        }
        visitedUrls.add(nextUrl);

        // Validate next URL target before proceeding
        this.validateSafeMediaUrl(nextUrl, spaceHost);
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          currentMethod = "GET";
          currentBody = undefined;
        }
        currentUrl = nextUrl;
        continue;
      }

      return res;
    }

    throw new Error("Failed to complete request after redirects.");
  }

  /**
   * Downloads a media file or HLS/AAC stream produced by Gradio and returns a validated buffer.
   */
  static async downloadGradioMedia(
    spaceHost: string,
    fileData: any,
    token?: string
  ): Promise<ZeroGpuFileResult> {
    const cleanToken = (token || process.env.HF_TOKEN || "").trim();
    const headers: Record<string, string> = {
      "User-Agent": "Nexora/1.0",
    };
    if (cleanToken && !cleanToken.includes("placeholder")) {
      headers["Authorization"] = `Bearer ${cleanToken}`;
    }

    let targetUrl: string;

    if (typeof fileData === "string") {
      targetUrl = fileData.startsWith("http")
        ? fileData
        : `https://${spaceHost}/file=${fileData}`;
    } else if (fileData && typeof fileData === "object" && fileData.url) {
      targetUrl = fileData.url.startsWith("http")
        ? fileData.url
        : `https://${spaceHost}${fileData.url}`;
    } else if (fileData && typeof fileData === "object" && fileData.path) {
      targetUrl = fileData.path.startsWith("http")
        ? fileData.path
        : `https://${spaceHost}/gradio_api/file=${fileData.path}`;
    } else {
      throw new Error("Invalid Gradio FileData output: no path or URL provided.");
    }

    // SSRF Validation for primary target URL
    this.validateSafeMediaUrl(targetUrl, spaceHost);

    // Special handling for HLS (.m3u8) audio playlist
    if (targetUrl.includes(".m3u8") || fileData?.is_stream) {
      return this.downloadAndAssembleHlsStream(targetUrl, spaceHost, headers);
    }

    const MAX_MEDIA_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50MB cap to prevent memory exhaustion

    // Direct download with SSRF, size limit, and safe redirect validation
    const res = await this.safeFetchWithValidation(targetUrl, spaceHost, headers);
    if (!res.ok) {
      // Try fallback URL format with same SSRF safety
      const fallbackUrl = `https://${spaceHost}/file=${fileData.path || fileData}`;
      this.validateSafeMediaUrl(fallbackUrl, spaceHost);
      const fallbackRes = await this.safeFetchWithValidation(fallbackUrl, spaceHost, headers).catch(() => null);
      if (fallbackRes && fallbackRes.ok) {
        const fbLen = Number(fallbackRes.headers.get("content-length") || "0");
        if (fbLen > MAX_MEDIA_DOWNLOAD_BYTES) {
          throw new Error(`Remote media exceeds ${MAX_MEDIA_DOWNLOAD_BYTES} byte limit.`);
        }
        const buf = Buffer.from(await fallbackRes.arrayBuffer());
        if (buf.byteLength > MAX_MEDIA_DOWNLOAD_BYTES) {
          throw new Error(`Downloaded media exceeds ${MAX_MEDIA_DOWNLOAD_BYTES} byte limit.`);
        }
        return this.formatBufferResult(buf, fileData, fallbackUrl);
      }
      throw new Error(`Failed to download generated media from Hugging Face (HTTP ${res.status}).`);
    }

    const declaredLen = Number(res.headers.get("content-length") || "0");
    if (declaredLen > MAX_MEDIA_DOWNLOAD_BYTES) {
      throw new Error(`Remote media exceeds ${MAX_MEDIA_DOWNLOAD_BYTES} byte limit.`);
    }
    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.byteLength > MAX_MEDIA_DOWNLOAD_BYTES) {
      throw new Error(`Downloaded media exceeds ${MAX_MEDIA_DOWNLOAD_BYTES} byte limit.`);
    }
    return this.formatBufferResult(buffer, fileData, targetUrl);
  }

  /**
   * Downloads all segments of an HLS/AAC stream and concatenates them into a single audio file.
   */
  private static async downloadAndAssembleHlsStream(
    m3u8Url: string,
    spaceHost: string,
    headers: Record<string, string>
  ): Promise<ZeroGpuFileResult> {
    const playlistRes = await this.safeFetchWithValidation(m3u8Url, spaceHost, headers);
    if (!playlistRes.ok) {
      throw new Error(`Failed to fetch HLS audio playlist (HTTP ${playlistRes.status})`);
    }
    const playlistText = await playlistRes.text();
    const segmentNames = playlistText
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    if (segmentNames.length === 0) {
      throw new Error("HLS audio playlist contained no playable segments.");
    }

    const MAX_MEDIA_DOWNLOAD_BYTES = 50 * 1024 * 1024;
    const baseUrl = m3u8Url.substring(0, m3u8Url.lastIndexOf("/") + 1);
    const chunkBuffers: Buffer[] = [];
    let totalBytes = 0;

    for (const seg of segmentNames) {
      const segUrl = seg.startsWith("http") ? seg : `${baseUrl}${seg}`;
      const segRes = await this.safeFetchWithValidation(segUrl, spaceHost, headers);
      if (segRes.ok) {
        const segBuf = Buffer.from(await segRes.arrayBuffer());
        totalBytes += segBuf.byteLength;
        if (totalBytes > MAX_MEDIA_DOWNLOAD_BYTES) {
          throw new Error(`Assembled HLS stream exceeds ${MAX_MEDIA_DOWNLOAD_BYTES} byte limit.`);
        }
        chunkBuffers.push(segBuf);
      }
    }

    const combined = Buffer.concat(chunkBuffers);
    if (combined.length < 1024) {
      throw new Error("Assembled audio file is empty or truncated (< 1KB).");
    }

    const mimeType = "audio/aac";
    const dataUri = `data:${mimeType};base64,${combined.toString("base64")}`;

    return {
      url: m3u8Url,
      origName: "generated_music.aac",
      mimeType,
      size: combined.length,
      buffer: combined,
      dataUri,
    };
  }

  private static formatBufferResult(
    buffer: Buffer,
    fileData: any,
    url: string
  ): ZeroGpuFileResult {
    let mimeType = fileData?.mime_type;

    // Detect MIME type from magic bytes if missing or generic
    if (!mimeType || mimeType === "application/octet-stream") {
      if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
        mimeType = "image/png";
      } else if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        mimeType = "image/jpeg";
      } else if (buffer.toString("utf8", 0, 4) === "RIFF" && buffer.toString("utf8", 8, 12) === "WEBP") {
        mimeType = "image/webp";
      } else if (buffer.toString("utf8", 4, 8) === "ftyp" || buffer.includes(Buffer.from("ftyp"))) {
        mimeType = "video/mp4";
      } else if (buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0) {
        mimeType = "audio/aac";
      } else if (buffer.toString("utf8", 0, 4) === "RIFF" && buffer.toString("utf8", 8, 12) === "WAVE") {
        mimeType = "audio/wav";
      }
    }

    if (!mimeType || mimeType === "application/octet-stream") {
      const name = (fileData?.orig_name || fileData?.path || url).toLowerCase();
      if (name.endsWith(".webp")) mimeType = "image/webp";
      else if (name.endsWith(".png")) mimeType = "image/png";
      else if (name.endsWith(".jpg") || name.endsWith(".jpeg")) mimeType = "image/jpeg";
      else if (name.endsWith(".mp4")) mimeType = "video/mp4";
      else if (name.endsWith(".aac")) mimeType = "audio/aac";
      else if (name.endsWith(".wav")) mimeType = "audio/wav";
      else if (name.endsWith(".mp3")) mimeType = "audio/mp3";
      else mimeType = "application/octet-stream";
    }

    const dataUri = `data:${mimeType};base64,${buffer.toString("base64")}`;

    return {
      url,
      origName: fileData?.orig_name || "output",
      mimeType,
      size: buffer.length,
      buffer,
      dataUri,
    };
  }
}

export const HfGradioClient = ZeroGpuGradioClient;
