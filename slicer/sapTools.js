/**
 * Zero-RAG, Host-Locked Live SAP Spec & Documentation Slicer
 *
 * Architectural guarantees:
 * 1. Strict Zero-RAG: No vector DBs, embeddings, or pre-indexed local knowledge stores.
 * 2. Host Lock: Permits `https:` requests ONLY to `api.sap.com` and `help.sap.com`.
 * 3. Fetch-and-Slice: Search -> Outline -> Precision Slice (never dump raw specs).
 * 4. Zero Framework Coupling: No Express, Groq, or UI dependencies.
 */

export const ALLOWED_SAP_HOSTS = new Set(['api.sap.com', 'help.sap.com']);
export const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CACHE_ENTRIES = 120;
const MAX_REDIRECTS = 3;

class TtlCache {
  constructor(ttlMs = DEFAULT_TTL_MS, maxEntries = MAX_CACHE_ENTRIES) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.store = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    // Refresh recency
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs = this.ttlMs) {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) this.store.delete(oldestKey);
    }
    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
      cachedAt: new Date().toISOString()
    });
  }

  clear() {
    this.store.clear();
    this.hits = 0;
    this.misses = 0;
  }

  stats() {
    const now = Date.now();
    let activeEntries = 0;
    for (const [k, v] of this.store.entries()) {
      if (now > v.expiresAt) {
        this.store.delete(k);
      } else {
        activeEntries += 1;
      }
    }
    return {
      activeEntries,
      maxEntries: this.maxEntries,
      ttlMs: this.ttlMs,
      hits: this.hits,
      misses: this.misses
    };
  }
}

const liveCache = new TtlCache();

export function clearSapCache() {
  liveCache.clear();
}

export function getCacheStats() {
  return liveCache.stats();
}

/**
 * Strict Host Lock validator.
 * Permits `https:` URLs targeting ONLY `api.sap.com` or `help.sap.com`.
 */
export function assertOfficialSapUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Official SAP URL validation failed: URL must be a non-empty string.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Official SAP URL validation failed: Invalid URL "${rawUrl}".`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(
      `Host Lock rejected protocol "${parsed.protocol}" for "${rawUrl}". Only "https:" is permitted.`
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error('Host Lock rejected URL containing embedded credentials.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_SAP_HOSTS.has(host)) {
    throw new Error(
      `Host Lock rejected hostname "${host}". Only official hosts api.sap.com and help.sap.com are permitted.`
    );
  }

  return parsed.toString();
}

function isXsuaaLoginHtml(contentType, bodyText) {
  if (!bodyText) return false;
  const ct = (contentType || '').toLowerCase();
  if (!ct.includes('text/html') && !bodyText.trimStart().startsWith('<!DOCTYPE') && !bodyText.trimStart().startsWith('<html')) {
    return false;
  }
  return (
    bodyText.includes('fragmentAfterLogin') ||
    bodyText.includes('locationAfterLogin') ||
    bodyText.includes('authentication.eu10.hana.ondemand.com') ||
    bodyText.includes('/oauth/authorize')
  );
}

/**
 * Performs a host-locked live HTTPS fetch with TTL caching and safe redirect validation.
 */
export async function fetchOfficialSap(rawUrl, options = {}) {
  const canonicalUrl = assertOfficialSapUrl(rawUrl);
  const accept = options.accept || 'application/json, application/xml, text/xml, text/html;q=0.8, */*;q=0.5';
  const hasApiKey = Boolean(options.apiKey);
  const cacheKey = `${canonicalUrl}::accept=${accept}::auth=${hasApiKey ? '1' : '0'}`;

  if (!options.bypassCache) {
    const cached = liveCache.get(cacheKey);
    if (cached) {
      return {
        ...cached,
        cacheHit: true
      };
    }
  }

  const startedAt = Date.now();
  let currentUrl = canonicalUrl;
  let response = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const targetHost = new URL(currentUrl).hostname.toLowerCase();
    const headers = {
      Accept: accept,
      'User-Agent': 'sap-live-spec-assistant/1.0'
    };
    if (options.apiKey && targetHost === 'api.sap.com') {
      headers.APIKey = options.apiKey;
    }

    response = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs ?? 20000)
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) break;
      const resolvedNext = new URL(location, currentUrl).toString();
      try {
        currentUrl = assertOfficialSapUrl(resolvedNext);
      } catch (err) {
        const result = {
          ok: false,
          status: 401,
          requiresAuth: true,
          url: canonicalUrl,
          redirectBlockedTo: resolvedNext,
          contentType: response.headers.get('content-type') || '',
          text: '',
          byteLength: 0,
          fetchedAt: new Date().toISOString(),
          elapsedMs: Date.now() - startedAt,
          cacheHit: false,
          error: `SAP endpoint redirected to non-whitelisted host (${err.message}). Authentication may be required.`
        };
        return result;
      }
      continue;
    }
    break;
  }

  const text = await response.text();
  const contentType = response.headers.get('content-type') || '';
  const byteLength = Buffer.byteLength(text, 'utf8');
  const requiresAuth = response.status === 401 || response.status === 403 || isXsuaaLoginHtml(contentType, text);

  const result = {
    ok: response.ok && !requiresAuth,
    status: requiresAuth && response.ok ? 401 : response.status,
    requiresAuth,
    url: currentUrl,
    contentType,
    text: requiresAuth ? '' : text,
    byteLength,
    fetchedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    cacheHit: false
  };

  if (result.ok) {
    liveCache.set(cacheKey, result, options.ttlMs ?? DEFAULT_TTL_MS);
  }

  return result;
}

function escapeODataString(value) {
  return String(value).replace(/'/g, "''");
}

function safeJsonParse(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function stripHtmlTags(input) {
  return String(input || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&hellip;/gi, '...')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// STEP 1: SEARCH (api.sap.com & help.sap.com)
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(['sap', 'api', 'the', 'for', 'and', 'with', 'how', 'to', 'in', 'of']);

function tokenizeQuery(query) {
  return String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
}

function scoreCatalogItem(item, rawQuery, tokens, serviceType) {
  if (serviceType) {
    const code = (item.ServiceCode || '').toUpperCase();
    if (code !== serviceType.toUpperCase()) return -1;
  }

  const name = (item.Name || '').toLowerCase();
  const title = (item.Title || '').toLowerCase();
  const shortText = (item.ShortText || '').toLowerCase();
  const ordId = (item.OrdId || '').toLowerCase();
  const qLower = rawQuery.toLowerCase().trim();

  let score = 0;
  if (name === qLower) score += 150;
  if (title === qLower) score += 120;
  if (qLower.length >= 3 && title.includes(qLower)) score += 60;
  if (qLower.length >= 3 && name.includes(qLower)) score += 55;
  if (qLower.length >= 3 && shortText.includes(qLower)) score += 25;

  const meaningful = tokens.filter((t) => !STOP_WORDS.has(t));
  const activeTokens = meaningful.length > 0 ? meaningful : tokens;
  let matchedTokens = 0;

  for (const tok of activeTokens) {
    let tokScore = 0;
    if (name.includes(tok)) tokScore = Math.max(tokScore, 22);
    if (title.includes(tok)) tokScore = Math.max(tokScore, 25);
    if (ordId.includes(tok)) tokScore = Math.max(tokScore, 14);
    if (shortText.includes(tok)) tokScore = Math.max(tokScore, 10);
    if (tokScore > 0) matchedTokens += 1;
    score += tokScore;
  }

  if (activeTokens.length > 1 && matchedTokens === activeTokens.length) {
    score += 30;
  }
  if (activeTokens.length > 0 && matchedTokens === 0 && score === 0) {
    return 0;
  }

  // Prefer tighter canonical title matches (e.g. "Sales Order (A2X)" over "Sales Order Without Charge (A2X)")
  const titleWords = title.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  if (titleWords.length > 0 && matchedTokens > 0) {
    score += Math.round((matchedTokens / titleWords.length) * 20);
  }
  if (/^api_/i.test(item.Name || '')) score += 4;

  // Slight preference for canonical S/4HANA / standard APIs over test/deprecated ones
  if (name.includes('test_tenant') || title.includes('test tenant')) score -= 40;
  if (/^(api_|ce_|op_api_)/i.test(item.Name || '')) score += 12;
  if ((item.Title || '').includes('(A2X)') || (item.Title || '').includes('(A2A)')) score += 6;
  if (item.ServiceCode === 'ODATA' || item.ServiceCode === 'ODATAV4' || item.ServiceCode === 'REST') {
    score += 3;
  }

  return score;
}

/**
 * Live search across SAP Business Accelerator Hub (api.sap.com) catalog.
 */
export async function searchSapApis({ query, serviceType, limit = 5 } = {}, options = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    throw new Error('searchSapApis requires a non-empty "query".');
  }
  const cappedLimit = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const selectFields = 'Name,Title,ShortText,ServiceCode,Version,OrdId,ServiceUrl';

  // Fast-first tier: exact lookup + S/4HANA Cloud package + first 1,000 catalog entries in parallel
  const s4PackageUrl =
    "https://api.sap.com/odata/1.0/catalog.svc/ContentEntities.ContentPackages('SAPS4HANACloud')?$expand=Artifacts&$format=json";
  const firstPageUrl = `https://api.sap.com/odata/1.0/catalog.svc/APIContent.APIs?$top=1000&$skip=0&$select=${selectFields}&$format=json`;

  const exactCandidate = cleanQuery.replace(/\s+/g, '_');
  const exactUrl = `https://api.sap.com/odata/1.0/catalog.svc/APIContent.APIs?$filter=Name%20eq%20'${encodeURIComponent(
    escapeODataString(exactCandidate)
  )}'&$select=${selectFields}&$format=json`;

  const seen = new Map();
  let cacheHits = 0;
  let totalScanned = 0;
  let totalFetchedSources = 0;

  const ingestResponses = (responses) => {
    for (const res of responses) {
      if (!res || !res.ok) continue;
      totalFetchedSources += 1;
      if (res.cacheHit) cacheHits += 1;
      const parsed = safeJsonParse(res.text);

      if (Array.isArray(parsed?.d?.results)) {
        const items = parsed.d.results;
        totalScanned += items.length;
        for (const item of items) {
          if (item?.Name && !seen.has(item.Name)) {
            seen.set(item.Name, item);
          }
        }
      }

      if (Array.isArray(parsed?.d?.Artifacts?.results)) {
        const arts = parsed.d.Artifacts.results;
        totalScanned += arts.length;
        for (const art of arts) {
          if (art?.Type === 'API' && art?.Name && !seen.has(art.Name)) {
            seen.set(art.Name, {
              Name: art.Name,
              Title: art.DisplayName || art.Name,
              ShortText: art.Description || '',
              ServiceCode: art.SubType || 'API',
              Version: art.Version || '',
              OrdId: null,
              ServiceUrl: null
            });
          }
        }
      }
    }
  };

  const fastResponses = await Promise.all([
    fetchOfficialSap(exactUrl, { ...options, accept: 'application/json' }).catch(() => null),
    fetchOfficialSap(s4PackageUrl, { ...options, accept: 'application/json' }).catch(() => null),
    fetchOfficialSap(firstPageUrl, { ...options, accept: 'application/json' }).catch(() => null)
  ]);
  ingestResponses(fastResponses);

  const tokens = tokenizeQuery(cleanQuery);
  const scoreSeen = () => {
    const out = [];
    for (const item of seen.values()) {
      const score = scoreCatalogItem(item, cleanQuery, tokens, serviceType);
      if (score > 0) out.push({ item, score });
    }
    return out;
  };

  let scored = scoreSeen();
  const strongHits = scored.filter((x) => x.score >= 45).length;

  // Fallback: only scan remaining catalog pages (1000..3000) in parallel if fast tier had too few hits
  if (strongHits < cappedLimit) {
    const extraOffsets = [1000, 2000, 3000];
    const extraUrls = extraOffsets.map(
      (skip) =>
        `https://api.sap.com/odata/1.0/catalog.svc/APIContent.APIs?$top=1000&$skip=${skip}&$select=${selectFields}&$format=json`
    );
    const extraResponses = await Promise.all(
      extraUrls.map((u) => fetchOfficialSap(u, { ...options, accept: 'application/json' }).catch(() => null))
    );
    ingestResponses(extraResponses);
    scored = scoreSeen();
  }

  scored.sort((a, b) => b.score - a.score);
  const results = scored.slice(0, cappedLimit).map(({ item, score }) => ({
    name: item.Name,
    title: item.Title,
    shortText: (item.ShortText || '').slice(0, 160),
    serviceCode: item.ServiceCode,
    version: item.Version,
    ordId: item.OrdId || null,
    sandboxServiceUrl: item.ServiceUrl || null,
    hubUrl: `https://api.sap.com/api/${encodeURIComponent(item.Name)}/overview`,
    officialUrl: `https://api.sap.com/api/${encodeURIComponent(item.Name)}/overview`,
    score
  }));

  return {
    query: cleanQuery,
    serviceType: serviceType || null,
    totalCatalogScanned: totalScanned,
    resultCount: results.length,
    cacheHit: totalFetchedSources > 0 && cacheHits === totalFetchedSources,
    sourceUrl: 'https://api.sap.com/odata/1.0/catalog.svc/APIContent.APIs',
    results
  };
}

/**
 * Live search on SAP Help Portal (help.sap.com/http.svc/search).
 */
export async function searchSapHelp({ query, product, language = 'en-US', limit = 5 } = {}, options = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    throw new Error('searchSapHelp requires a non-empty "query".');
  }
  const cappedLimit = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const params = new URLSearchParams({
    q: cleanQuery,
    state: 'PRODUCTION',
    language,
    format: 'json',
    to: String(cappedLimit)
  });
  if (product) {
    params.set('product', String(product).trim());
  }

  const searchUrl = `https://help.sap.com/http.svc/search?${params.toString()}`;
  let res = await fetchOfficialSap(searchUrl, { ...options, accept: 'application/json' });
  if (!res.ok) {
    throw new Error(`SAP Help Portal search failed with HTTP ${res.status}`);
  }

  let json = safeJsonParse(res.text);
  let rawResults = json?.data?.results || [];

  // Fallback: SAP Help Portal expects internal product IDs; if a product filter yields 0 hits, retry unfiltered
  if (rawResults.length === 0 && product) {
    params.delete('product');
    const fallbackUrl = `https://help.sap.com/http.svc/search?${params.toString()}`;
    const fbRes = await fetchOfficialSap(fallbackUrl, { ...options, accept: 'application/json' });
    if (fbRes.ok) {
      res = fbRes;
      json = safeJsonParse(fbRes.text);
      rawResults = json?.data?.results || [];
    }
  }

  const results = rawResults.slice(0, cappedLimit).map((item) => {
    const relUrl = item.url || '';
    const fullUrl = relUrl.startsWith('https://') ? relUrl : `https://help.sap.com${relUrl.startsWith('/') ? '' : '/'}${relUrl}`;
    let safeUrl = fullUrl;
    try {
      safeUrl = assertOfficialSapUrl(fullUrl);
    } catch {
      safeUrl = 'https://help.sap.com/';
    }
    return {
      title: item.title || 'Untitled SAP Help Topic',
      description: (item.description || '').slice(0, 160),
      product: item.product || '',
      productId: item.productId || '',
      version: item.version || '',
      deliverableTitle: item.deliverableTitle || '',
      date: item.date || '',
      snippet: stripHtmlTags(item.snippet || '').slice(0, 160),
      url: safeUrl,
      officialUrl: safeUrl
    };
  });

  return {
    query: cleanQuery,
    language,
    cacheHit: res.cacheHit,
    fetchedAt: res.fetchedAt,
    elapsedMs: res.elapsedMs,
    sourceUrl: res.url,
    resultCount: results.length,
    results
  };
}

// ---------------------------------------------------------------------------
// STEP 2: OUTLINE (API Details, OpenAPI Spec Outline, EDMX Metadata Outline)
// ---------------------------------------------------------------------------

/**
 * Fetches rich live metadata for a single SAP API from api.sap.com.
 */
export async function getSapApiDetails({ apiName } = {}, options = {}) {
  const cleanName = String(apiName || '').trim();
  if (!cleanName) {
    throw new Error('getSapApiDetails requires a non-empty "apiName".');
  }

  const select = [
    'Name',
    'ID',
    'Title',
    'ShortText',
    'Description',
    'Direction',
    'Version',
    'ServiceCode',
    'ServiceUrl',
    'Deprecated',
    'State',
    'ChangeLog',
    'ExternalDocs',
    'ReleaseInfo',
    'BusinessObjects',
    'Successors',
    'OrdId',
    'Scope',
    'Extensible',
    'ExtensibleDescription',
    'DocumentationLabels',
    'Servers'
  ].join(',');

  const url = `https://api.sap.com/odata/1.0/catalog.svc/APIContent.APIs?$filter=Name%20eq%20'${encodeURIComponent(
    escapeODataString(cleanName)
  )}'&$expand=Versions&$select=${select}&$format=json`;

  const res = await fetchOfficialSap(url, { ...options, accept: 'application/json' });
  if (!res.ok) {
    throw new Error(`Failed to fetch API details for "${cleanName}" (HTTP ${res.status}).`);
  }

  const parsed = safeJsonParse(res.text);
  const item = parsed?.d?.results?.[0];
  if (!item) {
    return {
      found: false,
      apiName: cleanName,
      sourceUrl: res.url,
      message: `No API named "${cleanName}" was found in the live api.sap.com catalog.`
    };
  }

  const externalDocsRaw = safeJsonParse(item.ExternalDocs) || {};
  const externalDocs = Object.entries(externalDocsRaw)
    .map(([key, val]) => {
      const docUrl = val?.url || '';
      let official = false;
      try {
        assertOfficialSapUrl(docUrl);
        official = true;
      } catch {
        official = false;
      }
      return {
        key,
        description: val?.description || key,
        url: docUrl,
        officialUrl: docUrl,
        officialHostLocked: official,
        ...(docUrl.includes('/http.svc/ahp2/')
          ? { note: 'Legacy ahp2 alias; use search_sap_help to find readable /docs/... topics for read_sap_help_page.' }
          : {})
      };
    })
    .filter((d) => d.url);

  const labelsRaw = safeJsonParse(item.DocumentationLabels) || [];
  const documentationLabels = {};
  for (const label of labelsRaw) {
    if (label?.name && Array.isArray(label.values)) {
      documentationLabels[label.name] = label.values.map((v) => v.text).filter(Boolean);
    }
  }

  const servers = (safeJsonParse(item.Servers) || []).map((s) => s.url).filter(Boolean);
  const versions = (item.Versions?.results || []).map((v) => ({
    version: v.Version || v.Name,
    state: v.State
  }));

  const encodedId = encodeURIComponent(item.Name);

  return {
    found: true,
    name: item.Name,
    title: item.Title,
    shortText: item.ShortText,
    description: item.Description,
    serviceCode: item.ServiceCode,
    direction: item.Direction,
    version: item.Version,
    state: item.State,
    deprecated: item.Deprecated,
    ordId: item.OrdId,
    businessObjects: item.BusinessObjects ? item.BusinessObjects.split(',').map((s) => s.trim()) : [],
    scope: item.Scope,
    extensible: item.Extensible,
    extensibleDescription: item.ExtensibleDescription || null,
    servers,
    documentationLabels,
    externalDocs,
    versions,
    officialUrl: `https://api.sap.com/api/${encodedId}/overview`,
    rawSpecDownloadRequiresApiKey: !options.apiKey,
    ...(options.apiKey
      ? {}
      : {
          rawSpecAccessNote:
            'SAP_API_HUB_KEY is not configured, so /$value?type=json and /$value?type=edmx will return requiresAuth: true. Use search_sap_help and read_sap_help_page for official entity sets, operations, and field documentation.'
        }),
    officialUrls: {
      hubOverview: `https://api.sap.com/api/${encodedId}/overview`,
      catalogApi: res.url,
      openApiSpec: `https://api.sap.com/odata/1.0/catalog.svc/APIContent.APIs('${encodedId}')/$value?type=json`,
      edmxMetadata: `https://api.sap.com/odata/1.0/catalog.svc/APIContent.APIs('${encodedId}')/$value?type=edmx`,
      catalogServiceMetadata: 'https://api.sap.com/odata/1.0/catalog.svc/$metadata'
    },
    cacheHit: res.cacheHit,
    fetchedAt: res.fetchedAt,
    elapsedMs: res.elapsedMs
  };
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseXmlAttributes(attrText) {
  const attrs = {};
  const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = attrRegex.exec(attrText)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] !== undefined ? match[2] : match[3]);
  }
  return attrs;
}

/**
 * Pure-JS OData EDMX ($metadata) parser supporting OData V2 and V4.
 */
export function parseEdmx(xmlText) {
  const namespaces = [];
  const entityTypes = [];
  const complexTypes = [];
  const entitySets = [];
  const singletons = [];
  const associations = [];
  const actionsAndFunctions = [];

  const schemaRegex = /<(?:\w+:)?Schema\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?Schema>/gi;
  let schemaMatch;
  while ((schemaMatch = schemaRegex.exec(xmlText)) !== null) {
    const schemaAttrs = parseXmlAttributes(schemaMatch[1]);
    const ns = schemaAttrs.Namespace || 'Default';
    namespaces.push({ namespace: ns, alias: schemaAttrs.Alias || null });
    const body = schemaMatch[2];

    // EntityTypes
    const etRegex = /<(?:\w+:)?EntityType\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?EntityType>/gi;
    let etMatch;
    while ((etMatch = etRegex.exec(body)) !== null) {
      const etAttrs = parseXmlAttributes(etMatch[1]);
      const etBody = etMatch[2];

      const keys = [];
      const keyBlock = etBody.match(/<(?:\w+:)?Key\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Key>/i);
      if (keyBlock) {
        const refRegex = /<(?:\w+:)?PropertyRef\b([^>]*?)\/?\s*>/gi;
        let refMatch;
        while ((refMatch = refRegex.exec(keyBlock[1])) !== null) {
          const refAttrs = parseXmlAttributes(refMatch[1]);
          if (refAttrs.Name) keys.push(refAttrs.Name);
        }
      }

      const properties = [];
      const propRegex = /<(?:\w+:)?Property\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?Property>)/gi;
      let propMatch;
      while ((propMatch = propRegex.exec(etBody)) !== null) {
        const pa = parseXmlAttributes(propMatch[1]);
        properties.push({
          name: pa.Name,
          type: pa.Type,
          nullable: pa.Nullable !== 'false',
          maxLength: pa.MaxLength || null,
          precision: pa.Precision || null,
          scale: pa.Scale || null,
          label: pa['sap:label'] || null,
          quickInfo: pa['sap:quickinfo'] || null,
          creatable: pa['sap:creatable'] || null,
          updatable: pa['sap:updatable'] || null,
          filterable: pa['sap:filterable'] || null
        });
      }

      const navigationProperties = [];
      const navRegex = /<(?:\w+:)?NavigationProperty\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?NavigationProperty>)/gi;
      let navMatch;
      while ((navMatch = navRegex.exec(etBody)) !== null) {
        const na = parseXmlAttributes(navMatch[1]);
        navigationProperties.push({
          name: na.Name,
          type: na.Type || null,
          relationship: na.Relationship || null,
          fromRole: na.FromRole || null,
          toRole: na.ToRole || null,
          partner: na.Partner || null
        });
      }

      entityTypes.push({
        namespace: ns,
        name: etAttrs.Name,
        fullName: `${ns}.${etAttrs.Name}`,
        baseType: etAttrs.BaseType || null,
        hasStream: etAttrs.HasStream === 'true',
        keys,
        properties,
        navigationProperties
      });
    }

    // ComplexTypes
    const ctRegex = /<(?:\w+:)?ComplexType\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?ComplexType>/gi;
    let ctMatch;
    while ((ctMatch = ctRegex.exec(body)) !== null) {
      const ctAttrs = parseXmlAttributes(ctMatch[1]);
      const ctBody = ctMatch[2];
      const properties = [];
      const propRegex = /<(?:\w+:)?Property\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:\w+:)?Property>)/gi;
      let propMatch;
      while ((propMatch = propRegex.exec(ctBody)) !== null) {
        const pa = parseXmlAttributes(propMatch[1]);
        properties.push({
          name: pa.Name,
          type: pa.Type,
          nullable: pa.Nullable !== 'false',
          maxLength: pa.MaxLength || null,
          label: pa['sap:label'] || null
        });
      }
      complexTypes.push({
        namespace: ns,
        name: ctAttrs.Name,
        fullName: `${ns}.${ctAttrs.Name}`,
        properties
      });
    }

    // Associations (OData V2)
    const assocRegex = /<(?:\w+:)?Association\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?Association>/gi;
    let assocMatch;
    while ((assocMatch = assocRegex.exec(body)) !== null) {
      const aa = parseXmlAttributes(assocMatch[1]);
      const ends = [];
      const endRegex = /<(?:\w+:)?End\b([^>]*?)\/?\s*>/gi;
      let endMatch;
      while ((endMatch = endRegex.exec(assocMatch[2])) !== null) {
        const ea = parseXmlAttributes(endMatch[1]);
        ends.push({ role: ea.Role, type: ea.Type, multiplicity: ea.Multiplicity });
      }
      associations.push({ namespace: ns, name: aa.Name, fullName: `${ns}.${aa.Name}`, ends });
    }

    // EntityContainer (EntitySets, Singletons, FunctionImports, ActionImports)
    const ecRegex = /<(?:\w+:)?EntityContainer\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?EntityContainer>/gi;
    let ecMatch;
    while ((ecMatch = ecRegex.exec(body)) !== null) {
      const ecBody = ecMatch[2];

      const esRegex = /<(?:\w+:)?EntitySet\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:\w+:)?EntitySet>)/gi;
      let esMatch;
      while ((esMatch = esRegex.exec(ecBody)) !== null) {
        const esa = parseXmlAttributes(esMatch[1]);
        entitySets.push({
          name: esa.Name,
          entityType: esa.EntityType,
          creatable: esa['sap:creatable'] || null,
          updatable: esa['sap:updatable'] || null,
          deletable: esa['sap:deletable'] || null
        });
      }

      const sgRegex = /<(?:\w+:)?Singleton\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:\w+:)?Singleton>)/gi;
      let sgMatch;
      while ((sgMatch = sgRegex.exec(ecBody)) !== null) {
        const sga = parseXmlAttributes(sgMatch[1]);
        singletons.push({ name: sga.Name, type: sga.Type });
      }

      const fiRegex = /<(?:\w+:)?(?:FunctionImport|ActionImport)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?(?:FunctionImport|ActionImport)>)/gi;
      let fiMatch;
      while ((fiMatch = fiRegex.exec(ecBody)) !== null) {
        const fia = parseXmlAttributes(fiMatch[1]);
        const params = [];
        if (fiMatch[2]) {
          const pRegex = /<(?:\w+:)?Parameter\b([^>]*?)\/?\s*>/gi;
          let pMatch;
          while ((pMatch = pRegex.exec(fiMatch[2])) !== null) {
            const pa = parseXmlAttributes(pMatch[1]);
            params.push({ name: pa.Name, type: pa.Type, mode: pa.Mode || 'In' });
          }
        }
        actionsAndFunctions.push({
          kind: fiMatch[0].includes('ActionImport') ? 'ActionImport' : 'FunctionImport',
          name: fia.Name,
          httpMethod: fia['m:HttpMethod'] || null,
          returnType: fia.ReturnType || null,
          entitySet: fia.EntitySet || null,
          parameters: params
        });
      }
    }

    // OData V4 Actions & Functions
    const afRegex = /<(?:\w+:)?(Action|Function)\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?\1>/gi;
    let afMatch;
    while ((afMatch = afRegex.exec(body)) !== null) {
      const afa = parseXmlAttributes(afMatch[2]);
      const params = [];
      const pRegex = /<(?:\w+:)?Parameter\b([^>]*?)\/?\s*>/gi;
      let pMatch;
      while ((pMatch = pRegex.exec(afMatch[3])) !== null) {
        const pa = parseXmlAttributes(pMatch[1]);
        params.push({ name: pa.Name, type: pa.Type, nullable: pa.Nullable !== 'false' });
      }
      const retMatch = afMatch[3].match(/<(?:\w+:)?ReturnType\b([^>]*?)\/?\s*>/i);
      const retAttrs = retMatch ? parseXmlAttributes(retMatch[1]) : {};
      actionsAndFunctions.push({
        kind: afMatch[1],
        name: afa.Name,
        isBound: afa.IsBound === 'true',
        returnType: retAttrs.Type || null,
        parameters: params
      });
    }
  }

  return {
    namespaces,
    entityTypes,
    complexTypes,
    entitySets,
    singletons,
    associations,
    actionsAndFunctions
  };
}

function buildOpenApiOutline(spec, rawBytes, url, resMeta) {
  const paths = spec.paths || {};
  const endpoints = [];
  const httpMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

  for (const [pathKey, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const [method, op] of Object.entries(pathItem)) {
      if (!httpMethods.has(method.toLowerCase()) || !op || typeof op !== 'object') continue;
      endpoints.push({
        method: method.toUpperCase(),
        path: pathKey,
        summary: op.summary || op.operationId || '',
        tags: Array.isArray(op.tags) ? op.tags : []
      });
    }
  }

  const schemasObj = spec.components?.schemas || spec.definitions || {};
  const schemaNames = Object.keys(schemasObj);

  const outlinePayload = {
    ok: true,
    specType: 'openapi',
    openApiVersion: spec.openapi || spec.swagger || 'unknown',
    sourceUrl: url,
    cacheHit: resMeta.cacheHit,
    fetchedAt: resMeta.fetchedAt,
    info: {
      title: spec.info?.title || 'Untitled OpenAPI Spec',
      version: spec.info?.version || '',
      description: (spec.info?.description || '').slice(0, 400)
    },
    servers: Array.isArray(spec.servers)
      ? spec.servers.map((s) => s.url)
      : spec.host
        ? [`https://${spec.host}${spec.basePath || ''}`]
        : [],
    tags: Array.isArray(spec.tags) ? spec.tags.slice(0, 20).map((t) => t.name).filter(Boolean) : [],
    totalCount: endpoints.length,
    endpointCount: endpoints.length,
    endpoints: endpoints.slice(0, 20),
    endpointsTruncated: endpoints.length > 20,
    schemaCount: schemaNames.length,
    schemaNames: schemaNames.slice(0, 20),
    schemasTruncated: schemaNames.length > 20
  };

  const outlineBytes = Buffer.byteLength(JSON.stringify(outlinePayload), 'utf8');
  outlinePayload.stats = {
    rawBytes,
    outlineBytes,
    reductionPercent: rawBytes > 0 ? Number((((rawBytes - outlineBytes) / rawBytes) * 100).toFixed(1)) : 0
  };
  return outlinePayload;
}

function buildEdmxOutline(parsedEdmx, rawBytes, url, resMeta) {
  const outlinePayload = {
    ok: true,
    specType: 'edmx',
    sourceUrl: url,
    cacheHit: resMeta.cacheHit,
    fetchedAt: resMeta.fetchedAt,
    namespaces: parsedEdmx.namespaces,
    totalCount: parsedEdmx.entitySets.length,
    entitySetCount: parsedEdmx.entitySets.length,
    entitySets: parsedEdmx.entitySets.slice(0, 20).map((es) => ({
      name: es.name,
      entityType: es.entityType
    })),
    entityTypeCount: parsedEdmx.entityTypes.length,
    entityTypes: parsedEdmx.entityTypes.slice(0, 20).map((et) => ({
      name: et.name,
      fullName: et.fullName,
      keys: et.keys,
      propertyCount: et.properties.length,
      navigationPropertyCount: et.navigationProperties.length
    })),
    complexTypeCount: parsedEdmx.complexTypes.length,
    complexTypes: parsedEdmx.complexTypes.slice(0, 20).map((ct) => ({
      name: ct.name,
      propertyCount: ct.properties.length
    })),
    actionOrFunctionCount: parsedEdmx.actionsAndFunctions.length,
    actionsAndFunctions: parsedEdmx.actionsAndFunctions.slice(0, 20).map((af) => ({
      kind: af.kind,
      name: af.name,
      httpMethod: af.httpMethod || null,
      returnType: af.returnType || null
    }))
  };

  const outlineBytes = Buffer.byteLength(JSON.stringify(outlinePayload), 'utf8');
  outlinePayload.stats = {
    rawBytes,
    outlineBytes,
    reductionPercent: rawBytes > 0 ? Number((((rawBytes - outlineBytes) / rawBytes) * 100).toFixed(1)) : 0
  };
  return outlinePayload;
}

/**
 * Step 2: Fetch a live OpenAPI JSON or OData EDMX ($metadata) spec and return a compact structural outline.
 */
export async function outlineSapSpec({ url, specFormat } = {}, options = {}) {
  const res = await fetchOfficialSap(url, {
    ...options,
    accept: 'application/json, application/xml, text/xml'
  });

  if (res.requiresAuth) {
    return {
      ok: false,
      requiresAuth: true,
      url: res.url,
      status: res.status,
      message:
        'This SAP Business Accelerator Hub spec download requires an authenticated SAP API Hub session or APIKey (SAP_API_HUB_KEY).',
      suggestedFallback:
        'Use getSapApiDetails + searchSapHelp / readSapHelpPage for official documentation, or inspect https://api.sap.com/odata/1.0/catalog.svc/$metadata for a live public SAP OData EDMX.'
    };
  }

  if (!res.ok) {
    throw new Error(`Failed to fetch spec from "${url}" (HTTP ${res.status}).`);
  }

  const trimmed = res.text.trimStart();
  const isJson =
    specFormat === 'openapi' ||
    res.contentType.includes('json') ||
    trimmed.startsWith('{');

  if (isJson) {
    const spec = safeJsonParse(res.text);
    if (!spec || (!spec.paths && !spec.openapi && !spec.swagger)) {
      throw new Error(`Response from "${url}" was JSON but not a valid OpenAPI/Swagger document.`);
    }
    return buildOpenApiOutline(spec, res.byteLength, res.url, res);
  }

  const isXml =
    specFormat === 'edmx' ||
    res.contentType.includes('xml') ||
    trimmed.startsWith('<');

  if (isXml && (res.text.includes('Edmx') || res.text.includes('<Schema'))) {
    const parsed = parseEdmx(res.text);
    return buildEdmxOutline(parsed, res.byteLength, res.url, res);
  }

  throw new Error(`Unsupported spec payload from "${url}" (content-type: ${res.contentType || 'unknown'}).`);
}

// ---------------------------------------------------------------------------
// STEP 3: PRECISION SLICE (OpenAPI Endpoint/Schema, EDMX Entity, Help Page)
// ---------------------------------------------------------------------------

function collectRefs(node, spec, resolved, depth = 0, maxDepth = 4) {
  if (!node || typeof node !== 'object' || depth > maxDepth) return;
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, spec, resolved, depth, maxDepth);
    return;
  }

  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
    const refPath = node.$ref;
    if (!resolved[refPath]) {
      const parts = refPath.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
      let target = spec;
      for (const part of parts) {
        target = target && typeof target === 'object' ? target[part] : undefined;
      }
      if (target !== undefined) {
        resolved[refPath] = target;
        collectRefs(target, spec, resolved, depth + 1, maxDepth);
      }
    }
  }

  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') {
      collectRefs(val, spec, resolved, depth, maxDepth);
    }
  }
}

/**
 * Step 3a: Precision slice a single OpenAPI endpoint + recursively resolved $ref schemas.
 */
export async function sliceOpenApiEndpoint({ url, path: targetPath, method = 'GET' } = {}, options = {}) {
  const cleanPath = String(targetPath || '').trim();
  const cleanMethod = String(method || 'GET').trim().toLowerCase();
  if (!cleanPath) {
    throw new Error('sliceOpenApiEndpoint requires a non-empty "path".');
  }

  const res = await fetchOfficialSap(url, { ...options, accept: 'application/json' });
  if (res.requiresAuth) {
    return {
      ok: false,
      requiresAuth: true,
      url: res.url,
      message: 'Authentication (SAP_API_HUB_KEY) is required to download this OpenAPI spec from api.sap.com.'
    };
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch OpenAPI spec from "${url}" (HTTP ${res.status}).`);
  }

  const spec = safeJsonParse(res.text);
  const paths = spec?.paths || {};
  let matchedPath = Object.keys(paths).find((p) => p === cleanPath) ||
    Object.keys(paths).find((p) => p.toLowerCase() === cleanPath.toLowerCase());

  if (!matchedPath) {
    const suggestions = Object.keys(paths)
      .filter((p) => p.toLowerCase().includes(cleanPath.toLowerCase()))
      .slice(0, 15);
    return {
      ok: false,
      found: false,
      sourceUrl: res.url,
      requestedPath: cleanPath,
      requestedMethod: cleanMethod.toUpperCase(),
      message: `Path "${cleanPath}" not found in OpenAPI spec.`,
      candidatePaths: suggestions
    };
  }

  const pathItem = paths[matchedPath];
  const operation = pathItem[cleanMethod];
  if (!operation) {
    const availableMethods = Object.keys(pathItem).filter((k) =>
      ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(k.toLowerCase())
    );
    return {
      ok: false,
      found: false,
      sourceUrl: res.url,
      requestedPath: matchedPath,
      requestedMethod: cleanMethod.toUpperCase(),
      message: `Method ${cleanMethod.toUpperCase()} is not defined on "${matchedPath}".`,
      availableMethods: availableMethods.map((m) => m.toUpperCase())
    };
  }

  const sliceOperation = {
    pathParameters: pathItem.parameters || [],
    summary: operation.summary || '',
    description: operation.description || '',
    operationId: operation.operationId || null,
    tags: operation.tags || [],
    security: operation.security || spec.security || [],
    parameters: operation.parameters || [],
    requestBody: operation.requestBody || null,
    responses: operation.responses || {}
  };

  const resolvedSchemas = {};
  collectRefs(sliceOperation, spec, resolvedSchemas, 0, 4);

  const payload = {
    ok: true,
    found: true,
    specType: 'openapi-endpoint-slice',
    sourceUrl: res.url,
    cacheHit: res.cacheHit,
    fetchedAt: res.fetchedAt,
    apiTitle: spec.info?.title || '',
    apiVersion: spec.info?.version || '',
    servers: spec.servers || (spec.host ? [{ url: `https://${spec.host}${spec.basePath || ''}` }] : []),
    method: cleanMethod.toUpperCase(),
    path: matchedPath,
    operation: sliceOperation,
    resolvedSchemas
  };

  const sliceBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  payload.stats = {
    rawBytes: res.byteLength,
    sliceBytes,
    reductionPercent: res.byteLength > 0 ? Number((((res.byteLength - sliceBytes) / res.byteLength) * 100).toFixed(1)) : 0
  };
  return payload;
}

/**
 * Step 3b: Precision slice a single OpenAPI schema component/definition + its direct $ref dependencies.
 */
export async function sliceOpenApiSchema({ url, schemaName } = {}, options = {}) {
  const cleanName = String(schemaName || '').trim();
  if (!cleanName) {
    throw new Error('sliceOpenApiSchema requires a non-empty "schemaName".');
  }

  const res = await fetchOfficialSap(url, { ...options, accept: 'application/json' });
  if (res.requiresAuth) {
    return {
      ok: false,
      requiresAuth: true,
      url: res.url,
      message: 'Authentication (SAP_API_HUB_KEY) is required to download this OpenAPI spec from api.sap.com.'
    };
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch OpenAPI spec from "${url}" (HTTP ${res.status}).`);
  }

  const spec = safeJsonParse(res.text);
  const schemas = spec?.components?.schemas || spec?.definitions || {};
  const matchedName =
    Object.keys(schemas).find((k) => k === cleanName) ||
    Object.keys(schemas).find((k) => k.toLowerCase() === cleanName.toLowerCase());

  if (!matchedName) {
    const candidates = Object.keys(schemas)
      .filter((k) => k.toLowerCase().includes(cleanName.toLowerCase()))
      .slice(0, 15);
    return {
      ok: false,
      found: false,
      sourceUrl: res.url,
      requestedSchema: cleanName,
      candidateSchemas: candidates,
      message: `Schema "${cleanName}" not found.`
    };
  }

  const targetSchema = schemas[matchedName];
  const resolvedRefs = {};
  collectRefs(targetSchema, spec, resolvedRefs, 0, 3);

  const payload = {
    ok: true,
    found: true,
    specType: 'openapi-schema-slice',
    sourceUrl: res.url,
    cacheHit: res.cacheHit,
    fetchedAt: res.fetchedAt,
    schemaName: matchedName,
    schema: targetSchema,
    resolvedRefs
  };

  const sliceBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  payload.stats = {
    rawBytes: res.byteLength,
    sliceBytes,
    reductionPercent: res.byteLength > 0 ? Number((((res.byteLength - sliceBytes) / res.byteLength) * 100).toFixed(1)) : 0
  };
  return payload;
}

function formatCompactProperty(p) {
  const rawType = String(p.type || 'String').replace(/^Edm\./i, '');
  const typeWithLen = p.maxLength ? `${rawType}(${p.maxLength})` : rawType;
  const nonNullMark = p.nullable === false ? '!' : '';
  return `${p.name}:${typeWithLen}${nonNullMark}`;
}

/**
 * Parses an OData EDMX EntityType/ComplexType XML snippet into compact token-efficient JSON.
 */
export function compactEdmxEntityType(xmlSnippet) {
  const snippet = String(xmlSnippet || '');
  const keys = [];
  const keyBlock = snippet.match(/<(?:\w+:)?Key\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Key>/i);
  if (keyBlock) {
    const refRegex = /<(?:\w+:)?PropertyRef\b([^>]*?)\/?\s*>/gi;
    let refMatch;
    while ((refMatch = refRegex.exec(keyBlock[1])) !== null) {
      const refAttrs = parseXmlAttributes(refMatch[1]);
      if (refAttrs.Name) keys.push(refAttrs.Name);
    }
  }

  const properties = [];
  const propRegex = /<(?:\w+:)?Property\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:\w+:)?Property>)/gi;
  let propMatch;
  while ((propMatch = propRegex.exec(snippet)) !== null && properties.length < 60) {
    const pa = parseXmlAttributes(propMatch[1]);
    if (pa.Name) {
      properties.push(
        formatCompactProperty({
          name: pa.Name,
          type: pa.Type,
          maxLength: pa.MaxLength || null,
          nullable: pa.Nullable !== 'false'
        })
      );
    }
  }

  const navigationProperties = [];
  const navRegex = /<(?:\w+:)?NavigationProperty\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:\w+:)?NavigationProperty>)/gi;
  let navMatch;
  while ((navMatch = navRegex.exec(snippet)) !== null && navigationProperties.length < 25) {
    const na = parseXmlAttributes(navMatch[1]);
    if (na.Name) navigationProperties.push(na.Name);
  }

  return { keys, properties, navigationProperties };
}

function buildCompactSchemaFromEntity(entityOrComplex) {
  if (!entityOrComplex) return null;
  return {
    name: entityOrComplex.name,
    fullName: entityOrComplex.fullName || entityOrComplex.name,
    keys: entityOrComplex.keys || [],
    properties: (entityOrComplex.properties || []).slice(0, 60).map(formatCompactProperty),
    navigationProperties: (entityOrComplex.navigationProperties || []).slice(0, 25).map((n) => n.name)
  };
}

/**
 * Step 3c: Precision slice an EntityType, ComplexType, EntitySet, or Action/Function from an OData EDMX ($metadata) document.
 */
export async function sliceEdmxEntity({ url, entityName } = {}, options = {}) {
  const cleanName = String(entityName || '').trim();
  if (!cleanName) {
    throw new Error('sliceEdmxEntity requires a non-empty "entityName".');
  }

  const res = await fetchOfficialSap(url, { ...options, accept: 'application/xml, text/xml' });
  if (res.requiresAuth) {
    return {
      ok: false,
      requiresAuth: true,
      url: res.url,
      message: 'Authentication (SAP_API_HUB_KEY) is required to download this EDMX spec from api.sap.com.'
    };
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch EDMX from "${url}" (HTTP ${res.status}).`);
  }

  const parsed = parseEdmx(res.text);
  const targetLower = cleanName.toLowerCase();
  const shortLower = targetLower.includes('.') ? targetLower.split('.').pop() : targetLower;

  // Match EntitySet first if passed an EntitySet name (e.g. A_BusinessPartner or APIContent.APIs)
  const matchedEntitySet = parsed.entitySets.find(
    (es) => es.name.toLowerCase() === targetLower || es.name.toLowerCase() === shortLower
  );

  let entityTypeLookup = shortLower;
  if (matchedEntitySet?.entityType) {
    entityTypeLookup = matchedEntitySet.entityType.split('.').pop().toLowerCase();
  }

  const matchedEntityType = parsed.entityTypes.find(
    (et) =>
      et.name.toLowerCase() === entityTypeLookup ||
      et.fullName.toLowerCase() === targetLower ||
      et.name.toLowerCase() === shortLower
  );

  const matchedComplexType = !matchedEntityType
    ? parsed.complexTypes.find(
        (ct) => ct.name.toLowerCase() === shortLower || ct.fullName.toLowerCase() === targetLower
      )
    : null;

  const matchedAction =
    !matchedEntityType && !matchedComplexType
      ? parsed.actionsAndFunctions.find((af) => af.name.toLowerCase() === shortLower)
      : null;

  if (!matchedEntityType && !matchedComplexType && !matchedAction) {
    const candidateEntities = [
      ...parsed.entityTypes.map((e) => e.name),
      ...parsed.entitySets.map((e) => e.name),
      ...parsed.complexTypes.map((c) => c.name)
    ]
      .filter((name) => name.toLowerCase().includes(shortLower))
      .slice(0, 20);

    return {
      ok: false,
      found: false,
      specType: 'edmx-entity-slice',
      sourceUrl: res.url,
      requestedEntity: cleanName,
      candidateMatches: candidateEntities,
      message: `No EntityType, EntitySet, ComplexType, or Action matching "${cleanName}" was found in EDMX.`
    };
  }

  // Gather referenced ComplexTypes & Associations for rich context
  const referencedComplexTypes = [];
  const referencedAssociations = [];
  if (matchedEntityType) {
    const typeRefs = new Set(
      matchedEntityType.properties
        .map((p) => (p.type || '').replace(/^Collection\((.+)\)$/i, '$1'))
        .filter((t) => !t.startsWith('Edm.'))
    );
    for (const ct of parsed.complexTypes) {
      if (typeRefs.has(ct.fullName) || typeRefs.has(ct.name)) {
        referencedComplexTypes.push(ct);
      }
    }
    const relRefs = new Set(
      matchedEntityType.navigationProperties.map((n) => n.relationship).filter(Boolean)
    );
    for (const assoc of parsed.associations) {
      if (relRefs.has(assoc.fullName) || relRefs.has(assoc.name)) {
        referencedAssociations.push(assoc);
      }
    }
  }

  const relatedEntitySets = matchedEntityType
    ? parsed.entitySets.filter(
        (es) =>
          es.entityType === matchedEntityType.fullName ||
          es.entityType.endsWith(`.${matchedEntityType.name}`)
      )
    : matchedEntitySet
      ? [matchedEntitySet]
      : [];

  const payload = {
    ok: true,
    found: true,
    specType: 'edmx-entity-slice',
    sourceUrl: res.url,
    cacheHit: res.cacheHit,
    fetchedAt: res.fetchedAt,
    entitySet: matchedEntitySet || relatedEntitySets[0] || null,
    relatedEntitySets,
    compactSchema: buildCompactSchemaFromEntity(matchedEntityType || matchedComplexType),
    entityType: matchedEntityType || null,
    complexType: matchedComplexType || null,
    actionOrFunction: matchedAction || null,
    referencedComplexTypes,
    referencedAssociations
  };

  const sliceBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  payload.stats = {
    rawBytes: res.byteLength,
    sliceBytes,
    reductionPercent: res.byteLength > 0 ? Number((((res.byteLength - sliceBytes) / res.byteLength) * 100).toFixed(1)) : 0
  };
  return payload;
}

// ---------------------------------------------------------------------------
// STEP 3d: SAP Help Portal Topic Reader & Section Slicer
// ---------------------------------------------------------------------------

function decodeHtmlEntities(input) {
  return String(input || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&hellip;/gi, '...');
}

function cleanPreCode(rawPreHtml) {
  return decodeHtmlEntities(
    String(rawPreHtml || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\r\n/g, '\n')
    .trim();
}

function stripFragment(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    return u.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * Resolves relative or root-relative SAP Help Portal links against a base /docs/... URL
 * and strictly enforces the official SAP Host Lock.
 */
export function resolveHelpUrl(rawHref, baseUrl) {
  const href = String(rawHref || '').trim();
  if (!href || href.startsWith('#') || /^(?:mailto|javascript|tel):/i.test(href)) {
    return null;
  }

  try {
    let candidate = '';
    let isSameDeliverable = false;

    if (/^https?:\/\//i.test(href)) {
      candidate = href;
    } else if (href.startsWith('/')) {
      candidate = `https://help.sap.com${href}`;
    } else {
      const baseParsed = new URL(baseUrl);
      const docsMatch = baseParsed.pathname.match(/^\/docs\/([^/]+)\/([^/]+)(?:\/([^/]+))?/);
      if (docsMatch && !href.includes('/')) {
        const [, productUrl, deliverableUrl] = docsMatch;
        const cleanTopic = href.split('#')[0].split('?')[0];
        const nextUrl = new URL(`https://help.sap.com/docs/${productUrl}/${deliverableUrl}/${cleanTopic}`);
        for (const qp of ['locale', 'state', 'version']) {
          const val = baseParsed.searchParams.get(qp);
          if (val) nextUrl.searchParams.set(qp, val);
        }
        candidate = nextUrl.toString();
        isSameDeliverable = true;
      } else {
        candidate = new URL(href, baseUrl).toString();
      }
    }

    const validated = assertOfficialSapUrl(stripFragment(candidate));
    const validatedUrl = new URL(validated);
    if (validatedUrl.hostname.toLowerCase() !== 'help.sap.com') {
      return { url: validated, isSameDeliverable: false };
    }
    return { url: validated, isSameDeliverable };
  } catch {
    return null;
  }
}

function htmlToCleanMarkdown(html, baseUrl = 'https://help.sap.com/') {
  let md = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[\s\S]*?<\/nav>/gi, '');

  // Preserve pre/code blocks with intact newlines
  md = md.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => {
    const cleaned = cleanPreCode(code);
    return `\n\`\`\`\n${cleaned}\n\`\`\`\n`;
  });
  md = md.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, code) => `\`${stripHtmlTags(code)}\``);

  // Headings
  for (let level = 1; level <= 6; level += 1) {
    const hashes = '#'.repeat(level);
    const hRegex = new RegExp(`<h${level}[^>]*>([\\s\\S]*?)<\\/h${level}>`, 'gi');
    md = md.replace(hRegex, (_, inner) => `\n\n${hashes} ${stripHtmlTags(inner)}\n\n`);
  }

  // Table rows and cells
  md = md.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, row) => {
    const cells = [];
    const cellRegex = /<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let m;
    while ((m = cellRegex.exec(row)) !== null) {
      cells.push(stripHtmlTags(m[1]).replace(/\|/g, '\\|'));
    }
    return cells.length > 0 ? `\n| ${cells.join(' | ')} |` : '';
  });

  // Lists and paragraphs
  md = md.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, item) => `\n- ${stripHtmlTags(item)}`);
  md = md.replace(/<(?:p|div|section|br)[^>]*>/gi, '\n');

  // Links (resolved against baseUrl and host-locked)
  md = md.replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
    const label = stripHtmlTags(text);
    if (!label) return '';
    const resolved = resolveHelpUrl(href, baseUrl);
    return resolved ? `[${label}](${resolved.url})` : label;
  });

  // Strip remaining tags & collapse excessive blank lines
  md = decodeHtmlEntities(md.replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return md;
}

function extractHelpArtifacts(htmlBody, baseUrl) {
  const cleanSelf = stripFragment(baseUrl);

  // 1. Code / HTTP payload blocks
  const codeBlocks = [];
  const preRegex = /<pre[^>]*>([\s\S]*?)<\/pre>/gi;
  let preMatch;
  while ((preMatch = preRegex.exec(htmlBody)) !== null && codeBlocks.length < 4) {
    const text = cleanPreCode(preMatch[1]);
    if (text.length >= 10) {
      codeBlocks.push(text.slice(0, 750));
    }
  }

  // 2. HTML Tables (e.g., Mandatory/Optional properties or Operations)
  const tables = [];
  const tblRegex = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tblMatch;
  while ((tblMatch = tblRegex.exec(htmlBody)) !== null && tables.length < 3) {
    const rows = [];
    const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;
    while ((trMatch = trRegex.exec(tblMatch[1])) !== null && rows.length < 35) {
      const cells = [];
      const cellRegex = /<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi;
      let cMatch;
      while ((cMatch = cellRegex.exec(trMatch[1])) !== null) {
        cells.push(stripHtmlTags(cMatch[1]).slice(0, 220));
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length >= 2) {
      tables.push({
        headers: rows[0],
        rows: rows.slice(1)
      });
    }
  }

  // 3. Resolved official child links
  const childLinks = [];
  const seenUrls = new Set([cleanSelf]);
  const linkRegex = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let linkMatch;
  while ((linkMatch = linkRegex.exec(htmlBody)) !== null) {
    const resolved = resolveHelpUrl(linkMatch[1], baseUrl);
    if (!resolved || seenUrls.has(resolved.url)) continue;
    const title = stripHtmlTags(linkMatch[2]);
    if (!title) continue;
    seenUrls.add(resolved.url);
    childLinks.push({
      title: title.slice(0, 120),
      url: resolved.url,
      isSameDeliverable: resolved.isSameDeliverable
    });
  }

  return { codeBlocks, tables, childLinks };
}

function splitMarkdownSections(markdown) {
  const lines = markdown.split('\n');
  const sections = [];
  let current = { heading: 'Overview', level: 1, lines: [] };

  for (const line of lines) {
    const m = line.match(/^(#{1,6})\s+(.+)$/);
    if (m) {
      if (current.lines.join('\n').trim()) {
        sections.push({
          heading: current.heading,
          level: current.level,
          content: current.lines.join('\n').trim()
        });
      }
      current = { heading: m[2].trim(), level: m[1].length, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.join('\n').trim()) {
    sections.push({
      heading: current.heading,
      level: current.level,
      content: current.lines.join('\n').trim()
    });
  }
  return sections;
}

const CODING_LINK_HINTS = [
  'create',
  'post',
  'get',
  'update',
  'patch',
  'header',
  'item',
  'entity',
  'properties',
  'mandatory',
  'request',
  'response',
  'payload',
  'example',
  'auth',
  'communication',
  'csrf',
  'etag'
];

function scoreHelpChildLink(link, queryTokens) {
  const titleLower = (link.title || '').toLowerCase();
  const titleTokens = tokenizeQuery(titleLower);
  const urlLower = (link.url || '').toLowerCase();
  let score = link.isSameDeliverable ? 20 : 5;
  if (urlLower.includes('/docs/')) score += 10;
  if (urlLower.includes('/viewer/product/')) score -= 15;

  let matchedQueryTokens = 0;
  for (const tok of queryTokens) {
    if (titleLower.includes(tok)) {
      score += 40;
      matchedQueryTokens += 1;
    }
  }
  if (titleTokens.length > 0 && matchedQueryTokens > 0) {
    // Prefer tight exact title matches (e.g. "Create Sales Order" over "Create Sales Order Item")
    score += Math.round((matchedQueryTokens / titleTokens.length) * 35);
  }
  for (const hint of CODING_LINK_HINTS) {
    if (titleLower.includes(hint)) score += 3;
  }
  return score;
}

function selectRelevantSectionMarkdown(markdown, sectionQuery) {
  const sections = splitMarkdownSections(markdown);
  const outline = sections.map((s) => ({
    heading: s.heading,
    level: s.level,
    chars: s.content.length
  }));

  let selectedMarkdown = markdown;
  if (sectionQuery && sections.length > 0) {
    const queryTokens = tokenizeQuery(sectionQuery);
    const ranked = sections
      .map((sec) => {
        const hay = `${sec.heading} ${sec.content}`.toLowerCase();
        let score = 0;
        if (sec.heading.toLowerCase().includes(sectionQuery.toLowerCase())) score += 50;
        for (const t of queryTokens) {
          if (sec.heading.toLowerCase().includes(t)) score += 20;
          if (hay.includes(t)) score += 5;
        }
        return { sec, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    if (ranked.length > 0) {
      selectedMarkdown = ranked
        .slice(0, 4)
        .map((x) => `${'#'.repeat(x.sec.level)} ${x.sec.heading}\n\n${x.sec.content}`)
        .join('\n\n');
    }
  }

  return { outline, selectedMarkdown };
}

async function fetchSingleHelpTopic(canonicalUrl, options = {}) {
  const parsedUrl = new URL(canonicalUrl);
  if (parsedUrl.hostname.toLowerCase() !== 'help.sap.com') {
    throw new Error('readSapHelpPage only supports help.sap.com URLs.');
  }

  let htmlBody = '';
  let pageTitle = '';
  let cacheHit = false;
  let fetchedAt = new Date().toISOString();
  let rawBytes = 0;

  const docsMatch = parsedUrl.pathname.match(/^\/docs\/([^/]+)\/([^/]+)(?:\/([^/]+))?/);
  if (docsMatch) {
    const [, productUrl, deliverableUrl, topicUrl] = docsMatch;
    const dmParams = new URLSearchParams({
      product_url: productUrl,
      deliverable_url: deliverableUrl,
      version: parsedUrl.searchParams.get('version') || 'LATEST',
      language: parsedUrl.searchParams.get('locale') || parsedUrl.searchParams.get('language') || 'en-US',
      state: parsedUrl.searchParams.get('state') || 'PRODUCTION',
      loadlandingpageontopicnotfound: 'true'
    });
    if (topicUrl) {
      dmParams.set('topic_url', topicUrl);
    }

    const dmUrl = `https://help.sap.com/http.svc/deliverableMetadata?${dmParams.toString()}`;
    const dmRes = await fetchOfficialSap(dmUrl, { ...options, accept: 'application/json' });
    if (dmRes.ok) {
      const dmJson = safeJsonParse(dmRes.text);
      const deliverable = dmJson?.data?.deliverable;
      const buildNo = deliverable?.buildNo || deliverable?.build;
      const filePath = dmJson?.data?.filePath || topicUrl || deliverable?.landingPage || '';
      if (deliverable?.id && buildNo) {
        const pcParams = new URLSearchParams({
          deliverableInfo: '1',
          deliverable_id: String(deliverable.id),
          buildNo: String(buildNo),
          loadlandingpageontopicnotfound: 'true'
        });
        if (filePath) pcParams.set('file_path', filePath);

        const pcUrl = `https://help.sap.com/http.svc/pagecontent?${pcParams.toString()}`;
        const pcRes = await fetchOfficialSap(pcUrl, { ...options, accept: 'application/json' });
        if (pcRes.ok) {
          const pcJson = safeJsonParse(pcRes.text);
          htmlBody = pcJson?.data?.body || '';
          pageTitle = pcJson?.data?.title || deliverable.title || '';
          cacheHit = dmRes.cacheHit && pcRes.cacheHit;
          fetchedAt = pcRes.fetchedAt;
          rawBytes = pcRes.byteLength;
        }
      }
    }
  }

  if (!htmlBody) {
    const directRes = await fetchOfficialSap(canonicalUrl, { ...options, accept: 'text/html, application/json' });
    if (!directRes.ok) {
      throw new Error(`Failed to read SAP Help page "${canonicalUrl}" (HTTP ${directRes.status}).`);
    }
    htmlBody = directRes.text;
    cacheHit = directRes.cacheHit;
    fetchedAt = directRes.fetchedAt;
    rawBytes = directRes.byteLength;
    const titleMatch = htmlBody.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    pageTitle = titleMatch ? stripHtmlTags(titleMatch[1]) : '';
    if (htmlBody.includes('window.adobeDataLayer') && htmlBody.includes('/assets/index-') && htmlBody.length < 3000) {
      return {
        ok: false,
        isSpaShell: true,
        sourceUrl: canonicalUrl,
        title: pageTitle || 'SAP Help Portal',
        rawBytes
      };
    }
  }

  const markdown = htmlToCleanMarkdown(htmlBody, canonicalUrl);
  const { codeBlocks, tables, childLinks } = extractHelpArtifacts(htmlBody, canonicalUrl);
  const techNameMatch = markdown.match(/Technical name:\s*`?([A-Za-z0-9_]+)`?/i);
  const technicalEntityName = techNameMatch ? techNameMatch[1] : null;
  const sections = splitMarkdownSections(markdown);
  const headingTitle =
    sections[0]?.heading === 'Overview' && sections[1]?.heading ? sections[1].heading : sections[0]?.heading;

  return {
    ok: true,
    isSpaShell: false,
    sourceUrl: canonicalUrl,
    title: pageTitle || headingTitle || 'SAP Help Portal Topic',
    technicalEntityName,
    markdown,
    codeBlocks,
    tables,
    childLinks,
    cacheHit,
    fetchedAt,
    rawBytes
  };
}

/**
 * Reads and slices an official help.sap.com documentation page live,
 * optionally traversing relevant nested child links up to maxDepth (<= 3) safely within budget.
 */
export async function readSapHelpPage(
  { url, sectionQuery, followQuery, depth = 2, maxChildPages = 2, maxChars = 3000 } = {},
  options = {}
) {
  const canonicalUrl = assertOfficialSapUrl(url);
  const parsedUrl = new URL(canonicalUrl);
  if (parsedUrl.hostname.toLowerCase() !== 'help.sap.com') {
    throw new Error('readSapHelpPage only supports help.sap.com URLs.');
  }

  const maxDepth = Math.min(Math.max(Number(depth) || 2, 1), 3);
  const perHopLimit = Math.min(Math.max(Number(maxChildPages) || 2, 1), 2);
  const MAX_TOTAL_PAGES = 4;
  const charBudget = Math.min(Math.max(Number(maxChars) || 3000, 800), 3200);
  const queryTokens = tokenizeQuery(`${followQuery || ''} ${sectionQuery || ''}`);

  const visited = new Set([stripFragment(canonicalUrl)]);
  let currentLayer = [{ url: canonicalUrl, depth: 1 }];
  const traversedPages = [];
  const allCodeBlocks = [];
  const allTables = [];
  const remainingLinks = [];
  const seenRemainingUrls = new Set();

  let rootPage = null;
  let totalRawBytes = 0;
  let allCacheHits = true;
  let latestFetchedAt = new Date().toISOString();
  let depthReached = 1;

  while (currentLayer.length > 0 && traversedPages.length < MAX_TOTAL_PAGES) {
    const remainingSlots = MAX_TOTAL_PAGES - traversedPages.length;
    const batch = currentLayer.slice(0, remainingSlots);
    const fetchedBatch = await Promise.all(
      batch.map(async (item) => {
        try {
          const page = await fetchSingleHelpTopic(item.url, options);
          return { item, page, error: null };
        } catch (err) {
          return { item, page: null, error: err };
        }
      })
    );

    const nextLayer = [];

    for (const { item, page, error } of fetchedBatch) {
      if (error || !page) {
        if (!rootPage) throw new Error(`Failed to read SAP Help page "${item.url}".`);
        continue;
      }

      if (page.isSpaShell) {
        if (!rootPage) {
          return {
            ok: false,
            isSpaShell: true,
            specType: 'help-portal-slice',
            sourceUrl: canonicalUrl,
            title: page.title || 'SAP Help Portal',
            message:
              'This SAP Help Portal URL is a client-rendered shell (for example an ahp2 alias). Use search_sap_help to obtain a /docs/... topic URL, which this tool fetches via http.svc/pagecontent.',
            outline: [],
            content: '',
            childLinks: [],
            traversedPages: [],
            depthReached: 0,
            stats: { rawBytes: page.rawBytes, sliceBytes: 0, reductionPercent: 0 }
          };
        }
        continue;
      }

      if (!rootPage) rootPage = page;
      totalRawBytes += page.rawBytes;
      allCacheHits = allCacheHits && page.cacheHit;
      latestFetchedAt = page.fetchedAt;
      depthReached = Math.max(depthReached, item.depth);

      const { outline, selectedMarkdown } = selectRelevantSectionMarkdown(
        page.markdown,
        item.depth === 1 ? sectionQuery : followQuery || sectionQuery
      );

      traversedPages.push({
        depth: item.depth,
        title: page.title,
        url: page.sourceUrl,
        outline,
        excerpt: selectedMarkdown
      });

      for (const cb of page.codeBlocks) {
        if (allCodeBlocks.length < 4 && !allCodeBlocks.includes(cb)) {
          allCodeBlocks.push(cb);
        }
      }
      for (const tbl of page.tables) {
        if (allTables.length < 6) {
          allTables.push({
            ...tbl,
            sourceUrl: page.sourceUrl,
            pageTitle: page.title,
            technicalEntityName: page.technicalEntityName || null
          });
        }
      }

      const rankedChildren = [...page.childLinks]
        .map((lnk) => ({ lnk, score: scoreHelpChildLink(lnk, queryTokens) }))
        .sort((a, b) => b.score - a.score);

      let scheduledFromHere = 0;
      for (const { lnk } of rankedChildren) {
        const cleanLinkUrl = stripFragment(lnk.url);
        if (visited.has(cleanLinkUrl)) continue;

        if (
          item.depth < maxDepth &&
          scheduledFromHere < perHopLimit &&
          traversedPages.length + nextLayer.length < MAX_TOTAL_PAGES &&
          lnk.url.includes('/docs/')
        ) {
          visited.add(cleanLinkUrl);
          nextLayer.push({ url: lnk.url, depth: item.depth + 1 });
          scheduledFromHere += 1;
        } else if (!seenRemainingUrls.has(cleanLinkUrl) && remainingLinks.length < 15) {
          seenRemainingUrls.add(cleanLinkUrl);
          remainingLinks.push(lnk);
        }
      }
    }

    currentLayer = nextLayer;
  }

  // Allocate budget cleanly across traversed depths
  const perPageBudget = Math.max(700, Math.floor(charBudget / Math.max(traversedPages.length, 1)));
  const combinedParts = traversedPages.map((tp) => {
    const header = `[Depth ${tp.depth}] ${tp.title} (${tp.url})`;
    const body =
      tp.excerpt.length > perPageBudget ? `${tp.excerpt.slice(0, perPageBudget)}... [truncated]` : tp.excerpt;
    return `${header}\n${body}`;
  });
  const combinedRaw = combinedParts.join('\n\n---\n\n');
  const truncated = combinedRaw.length > charBudget;
  const contentSlice = truncated
    ? `${combinedRaw.slice(0, charBudget)}\n\n... [Truncated; pass sectionQuery or followQuery to target a specific heading]`
    : combinedRaw;

  const result = {
    ok: true,
    specType: 'help-portal-slice',
    sourceUrl: canonicalUrl,
    officialUrl: canonicalUrl,
    title: rootPage?.title || 'SAP Help Portal Topic',
    sectionQuery: sectionQuery || null,
    followQuery: followQuery || null,
    depthReached,
    traversedPages: traversedPages.map((tp) => ({
      depth: tp.depth,
      title: tp.title,
      url: tp.url
    })),
    outline: traversedPages[0]?.outline || [],
    codeBlocks: allCodeBlocks,
    tables: allTables,
    childLinks: remainingLinks,
    content: contentSlice,
    truncated,
    cacheHit: allCacheHits,
    fetchedAt: latestFetchedAt
  };

  const sliceBytes = Buffer.byteLength(contentSlice, 'utf8');
  result.stats = {
    rawBytes: totalRawBytes,
    sliceBytes,
    reductionPercent: totalRawBytes > 0 ? Number((((totalRawBytes - sliceBytes) / totalRawBytes) * 100).toFixed(1)) : 0
  };
  return result;
}

// ---------------------------------------------------------------------------
// Unified Coding Spec Builder (Machine-Consumable Output + Completeness)
// ---------------------------------------------------------------------------

function extractOperationsFromCodeBlocks(codeBlocks, sourceUrl) {
  const ops = [];
  const seen = new Set();
  const httpRegex = /\b(GET|POST|PUT|PATCH|DELETE)\s+(?:https?:\/\/[^\s/]+|<[^>]+>)?(\/[^\s`"'<>]+)/gi;

  for (const block of codeBlocks || []) {
    let m;
    while ((m = httpRegex.exec(block)) !== null) {
      const method = m[1].toUpperCase();
      const path = m[2];
      const key = `${method} ${path}`;
      if (!seen.has(key)) {
        seen.add(key);
        ops.push({ method, path, sourceUrl });
      }
    }
  }
  return ops;
}

function extractEntitiesFromHelpTables(tables, contentText) {
  const entities = [];
  const techNameMatch = String(contentText || '').match(/Technical name:\s*`?([A-Za-z0-9_]+)`?/i);
  const defaultEntitySet = techNameMatch ? techNameMatch[1] : null;

  for (const tbl of tables || []) {
    const headersLower = (tbl.headers || []).map((h) => h.toLowerCase());
    const propIdx = headersLower.findIndex((h) => h.includes('property') || h.includes('field'));
    const necIdx = headersLower.findIndex((h) => h.includes('necessity') || h.includes('mandatory') || h.includes('required'));
    if (propIdx === -1 || necIdx === -1) continue;

    const mandatoryFields = [];
    const optionalFields = [];
    for (const row of tbl.rows || []) {
      const propName = (row[propIdx] || '').trim();
      const necessity = (row[necIdx] || '').toLowerCase();
      if (!propName) continue;
      if (necessity.includes('mandatory') || necessity.includes('required')) {
        mandatoryFields.push(propName);
      } else if (necessity.includes('optional')) {
        optionalFields.push(propName);
      }
    }
    if (mandatoryFields.length > 0 || optionalFields.length > 0) {
      const resolvedEntityName = tbl.technicalEntityName || defaultEntitySet || tbl.pageTitle || 'UnknownEntity';
      entities.push({
        entitySet: resolvedEntityName,
        entityType: resolvedEntityName,
        keys: [],
        mandatoryFields: mandatoryFields.slice(0, 30),
        optionalFields: optionalFields.slice(0, 30),
        properties: [],
        navigationProperties: [],
        sourceUrl: tbl.sourceUrl || null
      });
    }
  }
  return entities;
}

/**
 * Aggregates all live SAP tool evidence into a deterministic, code-generation-ready codingSpec
 * with explicit completeness diagnostics.
 */
export function buildCodingSpecFromEvidence(toolEvidence = []) {
  const spec = {
    apiName: null,
    title: null,
    protocol: null,
    version: null,
    baseUrls: [],
    sandboxUrl: null,
    authentication: {
      methods: [],
      csrfRequired: false,
      requiredHeaders: [],
      communicationScenarios: []
    },
    operations: [],
    entities: [],
    samplePayloads: [],
    sources: [],
    completeness: {
      status: 'partial',
      requiresApiHubKey: false,
      depthReached: 1,
      missingParts: [],
      unfollowedChildLinksCount: 0
    }
  };

  const baseUrlSet = new Set();
  const authMethodSet = new Set();
  const headerSet = new Set();
  const commScenarioSet = new Set();
  const opKeySet = new Set();
  const entityMap = new Map();
  const sourceSet = new Set();
  const payloadSet = new Set();
  const missingSet = new Set();

  let hasEdmxOrOpenApiSpec = false;
  let hasApiDetails = false;
  let hasHelpSlice = false;

  const addSource = (rawUrl) => {
    if (!rawUrl || typeof rawUrl !== 'string') return;
    try {
      sourceSet.add(assertOfficialSapUrl(rawUrl));
    } catch {
      // Ignore non-official URLs
    }
  };

  for (const item of toolEvidence) {
    const toolName = item.tool || item.toolName;
    const out = item.output || item.sliceData;
    if (!out || typeof out !== 'object') continue;

    if (out.requiresAuth) {
      spec.completeness.requiresApiHubKey = true;
      missingSet.add('Raw OpenAPI/EDMX /$value download requires SAP_API_HUB_KEY');
      continue;
    }

    addSource(out.officialUrl || out.sourceUrl);

    if (toolName === 'get_sap_api_details' && out.found) {
      hasApiDetails = true;
      spec.apiName = out.name || spec.apiName;
      spec.title = out.title || spec.title;
      spec.protocol = out.serviceCode || spec.protocol;
      spec.version = out.version || spec.version;
      addSource(out.officialUrls?.hubOverview);

      for (const srv of out.servers || []) {
        if (srv.includes('sandbox.api.sap.com')) {
          spec.sandboxUrl = srv;
        } else {
          baseUrlSet.add(srv);
        }
      }

      const labels = out.documentationLabels || {};
      for (const m of labels['Authentication Methods'] || []) authMethodSet.add(m);
      for (const cs of labels['Communication Scenario'] || []) commScenarioSet.add(cs);

      if (out.rawSpecDownloadRequiresApiKey) {
        spec.completeness.requiresApiHubKey = true;
      }
      if (['ODATA', 'ODATAV4'].includes((out.serviceCode || '').toUpperCase())) {
        spec.authentication.csrfRequired = true;
        headerSet.add('X-CSRF-Token (required for POST/PATCH/PUT/DELETE; fetch via GET with X-CSRF-Token: Fetch)');
        headerSet.add('Accept: application/json');
      }
    }

    if (toolName === 'outline_sap_spec' && out.ok) {
      hasEdmxOrOpenApiSpec = true;
      spec.protocol = spec.protocol || (out.specType === 'openapi' ? 'REST' : 'ODATA');
      spec.title = spec.title || out.info?.title || null;
      for (const ep of out.endpoints || []) {
        const k = `${ep.method} ${ep.path}`;
        if (!opKeySet.has(k)) {
          opKeySet.add(k);
          spec.operations.push({ method: ep.method, path: ep.path, summary: ep.summary || '', sourceUrl: out.sourceUrl });
        }
      }
    }

    if (toolName === 'slice_openapi_endpoint' && out.ok && out.found) {
      hasEdmxOrOpenApiSpec = true;
      const k = `${out.method} ${out.path}`;
      if (!opKeySet.has(k)) opKeySet.add(k);
      spec.operations.unshift({
        method: out.method,
        path: out.path,
        summary: out.operation?.summary || '',
        parameters: out.operation?.parameters || [],
        requestBody: out.operation?.requestBody || null,
        responses: out.operation?.responses || {},
        resolvedSchemas: out.resolvedSchemas || {},
        sourceUrl: out.sourceUrl
      });
    }

    if (toolName === 'slice_edmx_entity' && out.ok && out.found) {
      hasEdmxOrOpenApiSpec = true;
      const cs = out.compactSchema || {};
      const keyName = out.entitySet?.name || cs.name || out.entityType?.name;
      if (keyName) {
        entityMap.set(keyName, {
          entitySet: out.entitySet?.name || keyName,
          entityType: cs.fullName || out.entityType?.fullName || null,
          keys: cs.keys || out.entityType?.keys || [],
          mandatoryFields: [],
          optionalFields: [],
          properties: cs.properties || [],
          navigationProperties: cs.navigationProperties || [],
          sourceUrl: out.sourceUrl
        });
      }
    }

    if (toolName === 'read_sap_help_page' && out.ok) {
      hasHelpSlice = true;
      if (out.depthReached) {
        spec.completeness.depthReached = Math.max(spec.completeness.depthReached, out.depthReached);
      }
      if (Array.isArray(out.childLinks)) {
        spec.completeness.unfollowedChildLinksCount += out.childLinks.length;
      }
      for (const tp of out.traversedPages || []) addSource(tp.url);

      for (const cb of out.codeBlocks || []) {
        if (/X-CSRF-Token/i.test(cb)) {
          spec.authentication.csrfRequired = true;
          headerSet.add('X-CSRF-Token');
        }
        if (/Content-Type:\s*application\/json/i.test(cb)) {
          headerSet.add('Content-Type: application/json');
        }
        if (cb.includes('{') && payloadSet.size < 3) {
          payloadSet.add(cb.slice(0, 750));
        }
      }

      for (const op of extractOperationsFromCodeBlocks(out.codeBlocks, out.sourceUrl)) {
        const k = `${op.method} ${op.path}`;
        if (!opKeySet.has(k)) {
          opKeySet.add(k);
          spec.operations.push(op);
        }
      }

      for (const ent of extractEntitiesFromHelpTables(out.tables, out.content)) {
        const existing = entityMap.get(ent.entitySet);
        if (existing) {
          existing.mandatoryFields = Array.from(new Set([...existing.mandatoryFields, ...ent.mandatoryFields]));
          existing.optionalFields = Array.from(new Set([...existing.optionalFields, ...ent.optionalFields]));
        } else {
          entityMap.set(ent.entitySet, ent);
        }
      }
    }
  }

  spec.baseUrls = Array.from(baseUrlSet);
  spec.authentication.methods = Array.from(authMethodSet);
  spec.authentication.requiredHeaders = Array.from(headerSet);
  spec.authentication.communicationScenarios = Array.from(commScenarioSet);
  spec.entities = Array.from(entityMap.values());
  spec.samplePayloads = Array.from(payloadSet);
  spec.sources = Array.from(sourceSet);

  if (spec.completeness.requiresApiHubKey && !hasEdmxOrOpenApiSpec) {
    missingSet.add('Full machine-readable EDMX/OpenAPI schema requires SAP_API_HUB_KEY for /$value downloads');
  }
  if (!hasApiDetails && !hasEdmxOrOpenApiSpec && !hasHelpSlice) {
    missingSet.add('No API metadata, spec slice, or Help Portal slice was executed');
  }
  if (spec.operations.length === 0 && spec.entities.length === 0) {
    missingSet.add('No endpoint operations or entity property definitions were extracted yet');
  }

  spec.completeness.missingParts = Array.from(missingSet);
  spec.completeness.status =
    spec.completeness.missingParts.length === 0 &&
    (hasEdmxOrOpenApiSpec || (hasApiDetails && hasHelpSlice && (spec.operations.length > 0 || spec.entities.length > 0)))
      ? 'complete'
      : 'partial';

  return spec;
}

// ---------------------------------------------------------------------------
// Tool Definitions & Dispatcher (Framework-agnostic for Groq / AI Core / MCP)
// ---------------------------------------------------------------------------

export const SAP_TOOL_DEFINITIONS = [
  {
    name: 'search_sap_apis',
    description:
      'Step 1 (Search): Search the live SAP Business Accelerator Hub (api.sap.com) catalog by keyword or technical API name (e.g., "Business Partner", "Sales Order", "API_BUSINESS_PARTNER"). Returns matching official APIs with ServiceCode and hub URLs.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search keywords or technical API name.'
        },
        serviceType: {
          type: 'string',
          description: 'Optional SAP service type filter such as ODATA, ODATAV4, REST, or SOAP.'
        },
        limit: {
          type: 'integer',
          description: 'Maximum results to return (1-10, default 5).'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'get_sap_api_details',
    description:
      'Step 2a (Outline): Fetch live SAP API metadata from api.sap.com for a specific technical apiName (e.g., "API_BUSINESS_PARTNER"). Returns description, auth methods, communication scenarios, servers, external Help Portal doc URLs, and OpenAPI/EDMX spec URLs.',
    parameters: {
      type: 'object',
      properties: {
        apiName: {
          type: 'string',
          description: 'Exact technical API Name from search_sap_apis (e.g., "API_BUSINESS_PARTNER").'
        }
      },
      required: ['apiName']
    }
  },
  {
    name: 'outline_sap_spec',
    description:
      'Step 2b (Outline): Fetch a live OpenAPI JSON or OData EDMX ($metadata) spec from an official api.sap.com URL and return a compact structural outline (endpoints/methods/schemas or EntitySets/EntityTypes/Actions) without dumping the full file.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Official https://api.sap.com/... spec or $metadata URL.'
        },
        specFormat: {
          type: 'string',
          enum: ['openapi', 'edmx'],
          description: 'Optional format hint: openapi or edmx.'
        }
      },
      required: ['url']
    }
  },
  {
    name: 'slice_openapi_endpoint',
    description:
      'Step 3a (Precision Slice): Extract ONLY a specific HTTP path + method from a live OpenAPI JSON spec on api.sap.com, including parameters, requestBody, responses, and recursively resolved $ref schemas.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Official https://api.sap.com/... OpenAPI JSON URL.'
        },
        path: {
          type: 'string',
          description: 'Exact endpoint path from outline_sap_spec (e.g., "/A_BusinessPartner").'
        },
        method: {
          type: 'string',
          description: 'HTTP method (GET, POST, PATCH, DELETE, etc.).'
        }
      },
      required: ['url', 'path', 'method']
    }
  },
  {
    name: 'slice_openapi_schema',
    description:
      'Step 3b (Precision Slice): Extract ONLY a named schema definition and its $ref dependencies from a live OpenAPI JSON spec on api.sap.com.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Official https://api.sap.com/... OpenAPI JSON URL.'
        },
        schemaName: {
          type: 'string',
          description: 'Exact schema name from outline_sap_spec.'
        }
      },
      required: ['url', 'schemaName']
    }
  },
  {
    name: 'slice_edmx_entity',
    description:
      'Step 3c (Precision Slice): Extract ONLY a specific EntityType, EntitySet, ComplexType, or Action/Function (keys, properties, SAP labels, navigation properties) from a live OData EDMX ($metadata) document on api.sap.com.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Official https://api.sap.com/... EDMX $metadata URL.'
        },
        entityName: {
          type: 'string',
          description: 'EntityType, EntitySet, ComplexType, or Action name from outline_sap_spec.'
        }
      },
      required: ['url', 'entityName']
    }
  },
  {
    name: 'search_sap_help',
    description:
      'Step 1 (Search Docs): Search official SAP Help Portal (help.sap.com) for API guides, OData service documentation, communication scenarios, and setup instructions.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query for SAP Help Portal.'
        },
        product: {
          type: 'string',
          description: 'Optional SAP product filter.'
        },
        limit: {
          type: 'integer',
          description: 'Maximum results (1-10, default 5).'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'read_sap_help_page',
    description:
      'Step 3d (Precision Slice Docs): Fetch an official help.sap.com topic page, resolve nested child links, and optionally traverse relevant child pages (depth 1-3) into compact Markdown, structured tables, and code/payload blocks.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Official https://help.sap.com/... page URL returned by search_sap_help.'
        },
        sectionQuery: {
          type: 'string',
          description: 'Optional keyword/heading query to slice only the relevant sections.'
        },
        followQuery: {
          type: 'string',
          description: 'Optional keywords to rank which nested child links to follow (e.g., "create sales order header mandatory").'
        },
        depth: {
          type: 'integer',
          description: 'Traversal depth (1-3, default 2; follows top relevant child links cleanly with cycle protection).'
        },
        maxChildPages: {
          type: 'integer',
          description: 'Maximum child links to follow per hop (1-2, default 2).'
        },
        maxChars: {
          type: 'integer',
          description: 'Optional character budget (800-3200, default 3000).'
        }
      },
      required: ['url']
    }
  }
];

const TOOL_HANDLERS = {
  search_sap_apis: searchSapApis,
  get_sap_api_details: getSapApiDetails,
  outline_sap_spec: outlineSapSpec,
  slice_openapi_endpoint: sliceOpenApiEndpoint,
  slice_openapi_schema: sliceOpenApiSchema,
  slice_edmx_entity: sliceEdmxEntity,
  search_sap_help: searchSapHelp,
  read_sap_help_page: readSapHelpPage
};

/**
 * Framework-agnostic tool executor for Groq, SAP AI Core Orchestration, or MCP servers.
 */
export async function executeSapTool(name, args = {}, options = {}) {
  const handler = TOOL_HANDLERS[name];
  if (!handler) {
    throw new Error(`Unknown SAP slicer tool "${name}".`);
  }
  return handler(args, options);
}
