const PRIMARY_DOMAINS = [
  "openai.com", "anthropic.com", "deepmind.google", "blog.google", "ai.google",
  "microsoft.com", "nvidia.com", "meta.com", "about.fb.com", "x.ai",
  "deepseek.com", "mistral.ai", "cohere.com", "huggingface.co", "amazon.science",
  "aboutamazon.com", "aws.amazon.com", "apple.com", "ibm.com", "intel.com",
  "qualcomm.com", "adobe.com", "stability.ai", "perplexity.ai", "salesforce.com",
  "oracle.com", "github.blog", "cloudflare.com", "mozilla.org",
  "nasa.gov", "esa.int", "who.int", "fda.gov", "cdc.gov", "nist.gov",
  "noaa.gov", "energy.gov", "sec.gov", "federalreserve.gov", "whitehouse.gov",
  "europa.eu", "gov.uk", "un.org", "worldbank.org", "imf.org",
];

const INDEPENDENT_DOMAINS = [
  "reuters.com", "apnews.com", "bbc.com", "bbc.co.uk", "bloomberg.com",
  "ft.com", "nytimes.com", "wsj.com", "theguardian.com", "npr.org",
  "pbs.org", "cnbc.com", "cnn.com", "dw.com", "france24.com",
  "aljazeera.com", "cbc.ca", "abc.net.au", "nbcnews.com", "cbsnews.com",
  "technologyreview.com", "arstechnica.com", "theverge.com", "wired.com",
  "techcrunch.com", "spectrum.ieee.org", "nature.com", "science.org",
  "newscientist.com", "scientificamerican.com", "engadget.com",
  "tomshardware.com", "venturebeat.com", "zdnet.com", "cnet.com",
];

const DIRECTORY_SEGMENTS = new Set([
  "category", "categories", "tag", "tags", "topic", "topics",
  "search", "feed", "author", "authors", "archive", "archives",
]);

function matchesDomain(host, domain) {
  return host === domain || host.endsWith("." + domain);
}

export function classifySourceHost(value) {
  const host = String(value || "").toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  if (!host) return null;

  if (PRIMARY_DOMAINS.some(domain => matchesDomain(host, domain))) return "primary";
  if (/(?:^|\.)gov(?:\.[a-z]{2})?$/.test(host) || host.endsWith(".int") || host.endsWith(".edu")) {
    return "primary";
  }
  if (INDEPENDENT_DOMAINS.some(domain => matchesDomain(host, domain))) return "independent";
  return null;
}

function parseRecentArticle(item, nowMs, maxAgeMs, maxFutureMs) {
  const rawUrl = String(item?.url || "").trim();
  let url;
  try {
    url = new URL(rawUrl);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
  } catch {
    return null;
  }

  const path = url.pathname.replace(/\/+$/, "");
  if (!path || path === "/") return null;
  const segments = path.split("/").filter(Boolean).map(segment => segment.toLowerCase());
  if (segments.some(segment => DIRECTORY_SEGMENTS.has(segment))) return null;
  if (["q", "query", "s", "search"].some(key => url.searchParams.has(key))) return null;

  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const sourceType = classifySourceHost(host);
  if (!sourceType) return null;

  const date = String(item?.datePublished || item?.publishedDate || "").slice(0, 80);
  const publishedAt = date ? Date.parse(date) : NaN;
  if (!Number.isFinite(publishedAt) ||
      publishedAt < nowMs - maxAgeMs ||
      publishedAt > nowMs + maxFutureMs) return null;

  const title = String(item?.name || item?.title || "").trim().slice(0, 220);
  const pageText = String(item?.text || "").trim();
  const fallbackText = String(item?.snippet || item?.description || "").trim();
  const text = (pageText || fallbackText).slice(0, 1800);
  if (!title || text.length < 80) return null;

  return {
    title,
    url: url.href,
    host,
    date,
    publishedAt,
    text,
    evidenceType: pageText ? "page_text" : "search_snippet",
    sourceType,
  };
}

/**
 * Keep only recent, dated, substantive articles from recognizable first-party
 * or independent editorial/technical domains. Domain classification is a
 * screening aid, not a guarantee that an individual article is correct.
 *
 * Selection policy: one primary source plus one independent source when both
 * exist; otherwise up to two independent sources; a lone primary source is
 * retained rather than padded with an unclassified result.
 */
export function selectTrustedSearchSources(results, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : 30 * 24 * 60 * 60 * 1000;
  const maxFutureMs = Number.isFinite(options.maxFutureMs) ? options.maxFutureMs : 24 * 60 * 60 * 1000;
  const maxSources = Math.min(2, Math.max(1, Number(options.maxSources) || 2));
  const rows = Array.isArray(results) ? results : [];
  const seenHosts = new Set();
  const candidates = [];

  for (const item of rows.slice(0, 20)) {
    const candidate = parseRecentArticle(item, nowMs, maxAgeMs, maxFutureMs);
    if (!candidate || seenHosts.has(candidate.host)) continue;
    seenHosts.add(candidate.host);
    candidates.push(candidate);
  }

  const primary = candidates.find(item => item.sourceType === "primary");
  const independent = candidates.find(item => item.sourceType === "independent" && item.host !== primary?.host);

  if (primary && independent) return [primary, independent].slice(0, maxSources);
  if (primary) return [primary].slice(0, maxSources);
  return candidates.filter(item => item.sourceType === "independent").slice(0, maxSources);
}

export function hasValidSearchCitations(answer, sourceCount) {
  const matches = [...String(answer || "").matchAll(/\[(\d{1,2})\]/g)];
  if (!matches.length || !Number.isInteger(sourceCount) || sourceCount < 1) return false;
  return matches.every(match => {
    const number = Number(match[1]);
    return number >= 1 && number <= sourceCount;
  });
}
