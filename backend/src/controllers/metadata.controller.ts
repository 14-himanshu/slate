import type { Request, Response } from "express";
import dns from "node:dns/promises";
import net from "node:net";

function isPrivateIp(address: string): boolean {
  const version = net.isIP(address);
  if (version === 4) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:")) return true;
    if (lower.startsWith("::ffff:")) return isPrivateIp(lower.slice(7));
    return false;
  }
  return true;
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("UNSAFE_PROTOCOL");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new Error("UNSAFE_HOST");
  }
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new Error("UNSAFE_IP");
    return parsed;
  }
  const records = await dns.lookup(hostname, { all: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw new Error("UNSAFE_IP");
  }
  return parsed;
}

async function safeFetchPreview(initialUrl: string, signal: AbortSignal): Promise<{ response: globalThis.Response; url: URL }> {
  let currentUrl = initialUrl;
  for (let i = 0; i <= 5; i++) {
    const safeUrl = await assertSafePublicUrl(currentUrl);
    const response = await fetch(safeUrl.toString(), {
      headers: {
        "User-Agent": "SlateBot/1.0 (+https://slate.dev)",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      redirect: "manual",
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("INVALID_REDIRECT");
      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }
    return { response, url: safeUrl };
  }
  throw new Error("TOO_MANY_REDIRECTS");
}

export async function getLinkPreview(req: Request, res: Response): Promise<void> {
  const urlString = req.query["url"] as string;
  if (!urlString) {
    res.status(400).json({ error: "URL is required" });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const { response, url } = await safeFetchPreview(urlString, controller.signal);

    if (!response.ok) {
      res.status(response.status).json({ error: "Failed to fetch URL" });
      return;
    }

    const contentType = response.headers.get("content-type");
    if (!contentType || !contentType.includes("text/html")) {
      res.json({ title: null, description: null, image: null, url: url.toString() });
      return;
    }

    const html = await response.text();

    // Simple Regex Parsing for OpenGraph tags
    const getMetaTag = (property: string) => {
      const regex = new RegExp(`<meta[^>]*property=["']${property}["'][^>]*content=["']([^"']+)["']`, 'i');
      const match = html.match(regex);
      if (match) return match[1];

      // Fallback: name attribute instead of property
      const regexName = new RegExp(`<meta[^>]*name=["']${property}["'][^>]*content=["']([^"']+)["']`, 'i');
      const matchName = html.match(regexName);
      if (matchName) return matchName[1];

      return null;
    };

    const getTitleTag = () => {
      const match = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      return match && match[1] ? match[1].trim() : null;
    };

    let title = getMetaTag("og:title") || getTitleTag();
    let description = getMetaTag("og:description") || getMetaTag("description");
    let image = getMetaTag("og:image");

    // Decode HTML entities (basic)
    const decode = (str: string | null | undefined) => {
      if (!str) return null;
      return str.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    };

    // Ensure absolute image URL
    if (image && !image.startsWith("http")) {
      if (image.startsWith("//")) {
        image = url.protocol + image;
      } else {
        const urlObj = new URL(url);
        if (image.startsWith("/")) {
          image = urlObj.origin + image;
        } else {
          image = urlObj.origin + urlObj.pathname.replace(/\/[^\/]*$/, '/') + image;
        }
      }
    }

    res.json({
      title: decode(title),
      description: decode(description),
      image,
      url: url.toString()
    });
  } catch (err) {
    if (err instanceof Error && (err.message === "UNSAFE_PROTOCOL" || err.message === "UNSAFE_HOST" || err.message === "UNSAFE_IP")) {
      res.status(400).json({ error: "URL is not allowed" });
      return;
    }
    res.status(500).json({ error: "Failed to parse URL metadata" });
  } finally {
    clearTimeout(timeout);
  }
}
