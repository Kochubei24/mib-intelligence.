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
  "techradar.com", "tech.eu", "siliconangle.com", "theregister.com",
  "axios.com", "fortune.com", "forbes.com", "businessinsider.com",
  "theinformation.com", "economist.com", "semianalysis.com", "techxplore.com",
  "phys.org", "sciencedaily.com", "restofworld.org", "platformer.news",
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

function resolveSourceType(host, options = {}) {
  if (Array.isArray(options.allowedDomains)) {
    const allowed = options.allowedDomains
      .map(value => String(value || "").toLowerCase().replace(/^www\./, "").replace(/\.$/, ""))
      .filter(Boolean);
    return allowed.some(domain => matchesDomain(host, domain)) ? "approved" : null;
  }
  return classifySourceHost(host);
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

function extractPublicationDate(item, pageText) {
  const dateFields = [
    item?.datePublished, item?.publishedDate, item?.published_date, item?.date,
  ].map(value => String(value || "").trim()).filter(Boolean);
  let date = dateFields[0] || "";
  let publishedAt = date ? Date.parse(date) : NaN;
  let dateBasis = "metadata";

  // Recover dates only from the opening of the page, never arbitrary body mentions.
  if (!Number.isFinite(publishedAt)) {
    const opening = String(pageText || "").slice(0, 650);
    const patterns = [
      /\b(20\d{2}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\b/,
      /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(20\d{2})\b/i,
      /\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2}),?\s+(20\d{2})\b/i,
      /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})\b/i,
    ];
    for (const pattern of patterns) {
      const match = opening.match(pattern);
      if (!match) continue;
      const candidateDate = match[0];
      const parsed = Date.parse(candidateDate);
      if (Number.isFinite(parsed)) {
        date = candidateDate;
        publishedAt = parsed;
        dateBasis = "page_text";
        break;
      }
    }
  }
  if (!Number.isFinite(publishedAt) && !date) dateBasis = "missing";
  return { date, publishedAt, dateBasis };
}

function parseRecentArticle(item, nowMs, maxAgeMs, maxFutureMs, options = {}) {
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
  const sourceType = resolveSourceType(host, options) || "unclassified";

  const title = String(item?.name || item?.title || "").trim().slice(0, 220);
  const pageText = String(item?.text || "").trim();
  const fallbackText = String(item?.snippet || item?.description || "").trim();
  const text = (pageText || fallbackText).slice(0, 1800);
  if (!title || text.length < 80) return null;

  let { date, publishedAt, dateBasis } = extractPublicationDate(item, text);

  if (Number.isFinite(publishedAt)) {
    if (publishedAt > nowMs + maxFutureMs) return null;
  } else if (options.allowUndated === true) {
    date = "не указана";
    publishedAt = null;
    dateBasis = "missing_allowed";
  } else {
    return null;
  }

  return {
    title,
    url: url.href,
    host,
    date,
    publishedAt,
    dateBasis,
    text,
    evidenceType: pageText ? "page_text" : "search_snippet",
    sourceType,
  };
}

/**
 * Keep recent, substantive articles from recognizable first-party or
 * independent editorial/technical domains. Publication dates are preferred;
 * the search provider's explicit freshness filter is a labelled fallback. Domain classification is a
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
  const maxSources = Math.min(3, Math.max(1, Number(options.maxSources) || 2));
  const rows = Array.isArray(results) ? results : [];
  const seenHosts = new Set();
  const candidates = [];

  for (const item of rows.slice(0, 20)) {
    const candidate = parseRecentArticle(item, nowMs, maxAgeMs, maxFutureMs, options);
    if (!candidate || seenHosts.has(candidate.host)) continue;
    seenHosts.add(candidate.host);
    candidates.push(candidate);
  }

  // Prefer recognized sources, but do not discard a potentially useful page
  // solely because its domain is absent from a hard-coded publisher list.
  return candidates.sort((a, b) => {
    const rank = { primary: 0, independent: 1, unclassified: 2 };
    return rank[a.sourceType] - rank[b.sourceType];
  }).slice(0, maxSources);
}

export function diagnoseSearchResults(results, options = {}) {
  const rows = Array.isArray(results) ? results : [];
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : 30 * 24 * 60 * 60 * 1000;
  const report = {
    received: rows.length,
    validUrls: 0,
    articlePages: 0,
    recognizedDomains: 0,
    pagesWithText: 0,
    recentByMetadata: 0,
    recentByPageText: 0,
    eligible: 0,
    stale: 0,
    missingDate: 0,
    shortText: 0,
    unrecognizedDomains: [],
    relevanceRejected: 0,
  };

  for (const item of rows.slice(0, 20)) {
    let url;
    try {
      url = new URL(String(item?.url || ""));
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) continue;
      report.validUrls++;
    } catch {
      continue;
    }

    const path = url.pathname.split("/").filter(Boolean).join("/");
    const segments = path.split("/").filter(Boolean).map(segment => segment.toLowerCase());
    if (!path || path === "/" ||
        segments.some(segment => DIRECTORY_SEGMENTS.has(segment)) ||
        ["q", "query", "s", "search"].some(key => url.searchParams.has(key))) continue;
    report.articlePages++;

    const rawHost = url.hostname.toLowerCase();
    const host = rawHost.startsWith("www.") ? rawHost.slice(4) : rawHost;
      const sourceType = resolveSourceType(host, options);
    if (!sourceType) {
      if (report.unrecognizedDomains.length < 8 && !report.unrecognizedDomains.includes(host)) {
        report.unrecognizedDomains.push(host);
      }
    } else {
      report.recognizedDomains++;
    }

    const text = String(item?.text || item?.snippet || item?.description || "").trim();
    if (text.length >= 80) report.pagesWithText++;
    else {
      report.shortText++;
      continue;
    }

    const { publishedAt, dateBasis } = extractPublicationDate(item, text);
    if (Number.isFinite(publishedAt)) {
      if (publishedAt <= nowMs + 24 * 60 * 60 * 1000) {
        if (dateBasis === "page_text") report.recentByPageText++;
        else report.recentByMetadata++;
      } else {
        report.stale++;
        continue;
      }
    } else if (options.allowUndated === true) {
      report.missingDate++;
    } else {
      report.missingDate++;
      continue;
    }

    if (sourceType) report.eligible++;
  }

  return report;
}

export function hasValidSearchCitations(answer, sourceCount) {
  const matches = [...String(answer || "").matchAll(/\[(\d{1,2})\]/g)];
  if (!matches.length || !Number.isInteger(sourceCount) || sourceCount < 1) return false;
  return matches.every(match => {
    const number = Number(match[1]);
    return number >= 1 && number <= sourceCount;
  });
}
