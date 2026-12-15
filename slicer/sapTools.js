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

/**
 * Normalizes whitespace around underscores in SAP technical identifiers
 * (e.g. "BADI_ ICL_ITEM" -> "BADI_ICL_ITEM", "BADI_ ICL _ CALC _BENSPLIT_AMOUNT" -> "BADI_ICL_CALC_BENSPLIT_AMOUNT").
 */
export function normalizeSapIdentifiers(text) {
  return String(text || '')
    .replace(
      /\b((?:OP_API|API|BADI|BAPI|SAP_COM|CL|IF|CE)(?:\s*_\s*[A-Za-z0-9][A-Za-z0-9_]*)+)\b/g,
      (match) => match.replace(/\s*_\s*/g, '_')
    )
    .replace(
      /\b(A(?:\s*_\s*[A-Z0-9][A-Za-z0-9_]*)+)\b/g,
      (match) => match.replace(/\s*_\s*/g, '_')
    );
}

/**
 * Slices text up to maxLen without breaking mid-word or mid-identifier.
 */
export function sliceAtWordBoundary(text, maxLen) {
  const str = String(text || '');
  if (str.length <= maxLen) return { text: str, truncated: false };
  let cut = maxLen;
  if (cut > 0 && /[A-Za-z0-9_/-]/.test(str[cut - 1]) && /[A-Za-z0-9_/-]/.test(str[cut])) {
    const windowStart = Math.max(0, cut - 100);
    const sliceWindow = str.slice(windowStart, cut);
    const lastBreak = Math.max(sliceWindow.lastIndexOf('\n'), sliceWindow.lastIndexOf(' '), sliceWindow.lastIndexOf('\t'));
    if (lastBreak > 0) {
      cut = windowStart + lastBreak;
    }
  }
  return { text: str.slice(0, cut).trimEnd(), truncated: true };
}

function stripHtmlTags(input) {
  const raw = String(input || '')
    .replace(/<wbr\b[^>]*>/gi, '')
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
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
  return normalizeSapIdentifiers(raw);
}

// ---------------------------------------------------------------------------
// STEP 1: SEARCH & SAP DOMAIN SYNONYM EXPANSION (Zero-RAG)
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set([
  'sap',
  'api',
  'the',
  'for',
  'and',
  'with',
  'how',
  'to',
  'in',
  'of',
  'on',
  'by',
  'from',
  'is',
  'are',
  'what',
  'find',
  'get',
  'list',
  'show',
  'data',
  'field',
  'fields',
  'entity',
  'endpoint'
]);

const SAP_SYNONYM_GROUPS = [
  ['buyer', 'customer', 'client', 'purchaser', 'SoldToParty', 'BusinessPartner', 'Customer', 'BillToParty', 'ShipToParty', 'PayerParty'],
  ['vendor', 'supplier', 'seller', 'creditor', 'Supplier', 'BusinessPartner', 'InvoicingParty', 'Vendor'],
  ['material', 'product', 'item', 'sku', 'part', 'article', 'goods', 'Product', 'Material', 'SalesOrderItem', 'PurchaseOrderItem'],
  ['invoice', 'billing', 'bill', 'receipt', 'BillingDocument', 'SupplierInvoice', 'CustomerInvoice', 'AccountingDocument'],
  ['po', 'purchase', 'procurement', 'requisition', 'PurchaseOrder', 'PurchaseOrderItem', 'PurchaseRequisition'],
  ['so', 'sales', 'order', 'SalesOrder', 'SalesOrderItem', 'SalesOrderType'],
  ['delivery', 'shipping', 'shipment', 'dispatch', 'freight', 'DeliveryDocument', 'OutboundDelivery', 'RequestedDeliveryDate', 'ShippingPoint'],
  ['price', 'amount', 'cost', 'currency', 'tax', 'NetAmount', 'TotalNetAmount', 'GrossAmount', 'TaxAmount', 'TransactionCurrency'],
  ['payment', 'terms', 'bank', 'iban', 'PaymentTerms', 'CustomerPaymentTerms', 'BankAccount'],
  ['company', 'organization', 'org', 'subsidiary', 'CompanyCode', 'SalesOrganization', 'PurchasingOrganization', 'DistributionChannel'],
  ['plant', 'warehouse', 'factory', 'facility', 'storage', 'Plant', 'StorageLocation', 'Warehouse'],
  ['address', 'street', 'city', 'country', 'postal', 'zip', 'Address', 'StreetName', 'CityName', 'Country', 'PostalCode'],
  ['gl', 'ledger', 'journal', 'accounting', 'GLAccount', 'JournalEntry', 'CostCenter', 'ProfitCenter'],
  ['status', 'approval', 'block', 'hold', 'OverallSDProcessStatus', 'DeliveryBlockReason', 'BillingBlockReason']
];

const SAP_PHRASE_SYNONYMS = {
  'sold to': ['SoldToParty', 'BusinessPartner', 'Customer'],
  'ship to': ['ShipToParty', 'DeliveryDocument'],
  'bill to': ['BillToParty', 'PayerParty', 'BillingDocument'],
  'sales order': ['SalesOrder', 'A_SalesOrder', 'SalesOrderItem'],
  'purchase order': ['PurchaseOrder', 'A_PurchaseOrder', 'PurchaseOrderItem'],
  'business partner': ['BusinessPartner', 'A_BusinessPartner', 'Customer', 'Supplier'],
  'delivery date': ['RequestedDeliveryDate', 'DeliveryDate', 'DeliveryDocument'],
  'payment terms': ['PaymentTerms', 'CustomerPaymentTerms'],
  'company code': ['CompanyCode'],
  'sales org': ['SalesOrganization'],
  'gl account': ['GLAccount']
};

export const SAP_TERM_SYNONYMS = (() => {
  const map = {};
  for (const group of SAP_SYNONYM_GROUPS) {
    const technicalPriority = group.filter((t) => /[A-Z]/.test(t));
    const plainTerms = group.filter((t) => !/[A-Z]/.test(t));
    const orderedGroup = [...technicalPriority, ...plainTerms];
    for (const term of group) {
      const key = term.toLowerCase();
      if (!map[key]) map[key] = [];
      for (const candidate of orderedGroup) {
        if (candidate.toLowerCase() !== key && !map[key].includes(candidate)) {
          map[key].push(candidate);
        }
      }
    }
  }
  for (const [phrase, targets] of Object.entries(SAP_PHRASE_SYNONYMS)) {
    map[phrase] = Array.from(new Set([...(map[phrase] || []), ...targets]));
  }
  return map;
})();

function splitCamelAndWords(text) {
  return String(text || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

function tokenizeQuery(query) {
  return String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
}

/**
 * Expands a plain-English or SAP query into normalized original tokens and SAP technical synonyms.
 */
export function expandSapQueryTerms(rawQuery) {
  const clean = String(rawQuery || '').trim();
  const qLower = clean.toLowerCase();
  const baseTokens = tokenizeQuery(clean);
  const splitTokens = splitCamelAndWords(clean);
  const originalTokens = Array.from(new Set([...baseTokens, ...splitTokens])).filter(
    (t) => !STOP_WORDS.has(t)
  );
  const effectiveOriginals = originalTokens.length > 0 ? originalTokens : baseTokens;

  const expandedTechnicalTerms = [];
  const expandedLowerSet = new Set();
  const addSynonym = (term) => {
    const t = String(term || '').trim();
    if (!t) return;
    if (!expandedTechnicalTerms.includes(t)) expandedTechnicalTerms.push(t);
    expandedLowerSet.add(t.toLowerCase());
    for (const part of splitCamelAndWords(t)) {
      if (!STOP_WORDS.has(part) && part.length >= 3) {
        expandedLowerSet.add(part);
      }
    }
  };

  for (const [phrase, targets] of Object.entries(SAP_PHRASE_SYNONYMS)) {
    if (qLower.includes(phrase)) {
      for (const target of targets) addSynonym(target);
    }
  }

  for (const tok of effectiveOriginals) {
    const syns = SAP_TERM_SYNONYMS[tok];
    if (Array.isArray(syns)) {
      for (const s of syns) addSynonym(s);
    }
  }

  return {
    rawQuery: clean,
    qLower,
    originalTokens: effectiveOriginals,
    expandedTechnicalTerms,
    expandedTokens: Array.from(expandedLowerSet),
    allTokens: Array.from(new Set([...effectiveOriginals, ...expandedLowerSet]))
  };
}

function scoreFieldText(text, queryInfo, { exactWeight = 50, tokenWeight = 22, synonymWeight = 34, subTokenWeight = 10 } = {}) {
  const raw = String(text || '');
  if (!raw) return 0;
  const lower = raw.toLowerCase();
  const words = splitCamelAndWords(raw);
  const wordSet = new Set(words);
  const compactText = lower.replace(/[^a-z0-9]/g, '');

  let score = 0;
  if (queryInfo.qLower.length >= 3) {
    if (lower === queryInfo.qLower) score += exactWeight * 2;
    else if (lower.includes(queryInfo.qLower)) score += exactWeight;
  }

  for (const tok of queryInfo.originalTokens) {
    if (wordSet.has(tok) || lower === tok) {
      score += tokenWeight + 6;
    } else if (tok.length >= 3 && (lower.includes(tok) || compactText.includes(tok))) {
      score += tokenWeight;
    }
  }

  // Direct technical synonym match (e.g., "buyer" -> "SoldToParty" or "Sold-to Party")
  let synHits = 0;
  for (const syn of queryInfo.expandedTechnicalTerms) {
    const synLower = syn.toLowerCase();
    const synCompact = synLower.replace(/[^a-z0-9]/g, '');
    const synWords = splitCamelAndWords(syn).filter((w) => !STOP_WORDS.has(w));
    if (lower === synLower || compactText === synCompact) {
      score += synonymWeight + 12;
      synHits += 1;
    } else if (synCompact.length >= 4 && compactText.includes(synCompact)) {
      score += synonymWeight;
      synHits += 1;
    } else if (synWords.length >= 2 && synWords.every((w) => wordSet.has(w))) {
      score += synonymWeight - 4;
      synHits += 1;
    }
  }

  if (synHits === 0) {
    for (const sub of queryInfo.expandedTokens) {
      if (sub.length >= 4 && wordSet.has(sub)) {
        score += subTokenWeight;
      }
    }
  }

  return score;
}

function scoreCatalogItem(item, rawQuery, tokens, serviceType, queryInfo = null) {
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

  // Semantic synonym expansion fallback when plain-English terms don't match SAP catalog titles verbatim
  if (queryInfo && queryInfo.expandedTechnicalTerms.length > 0) {
    for (const syn of queryInfo.expandedTechnicalTerms) {
      const synLower = syn.toLowerCase();
      const synParts = splitCamelAndWords(syn).filter((w) => !STOP_WORDS.has(w));
      if (name.includes(synLower) || title.includes(synLower)) {
        score += 24;
      } else if (synParts.length >= 2 && synParts.every((p) => title.includes(p) || name.includes(p))) {
        score += 20;
      } else if (shortText.includes(synLower)) {
        score += 10;
      }
    }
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

  const queryInfo = expandSapQueryTerms(cleanQuery);
  const tokens = tokenizeQuery(cleanQuery);
  const scoreSeen = () => {
    const out = [];
    for (const item of seen.values()) {
      const score = scoreCatalogItem(item, cleanQuery, tokens, serviceType, queryInfo);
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

  // Fallback 2: if plain-English terms yielded 0 Help Portal hits, retry with top SAP domain synonyms
  if (rawResults.length === 0) {
    const queryInfo = expandSapQueryTerms(cleanQuery);
    if (queryInfo.expandedTechnicalTerms.length > 0) {
      params.delete('product');
      params.set('q', queryInfo.expandedTechnicalTerms.slice(0, 3).join(' '));
      const synUrl = `https://help.sap.com/http.svc/search?${params.toString()}`;
      const synRes = await fetchOfficialSap(synUrl, { ...options, accept: 'application/json' });
      if (synRes.ok) {
        res = synRes;
        json = safeJsonParse(synRes.text);
        rawResults = json?.data?.results || [];
      }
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

function extractEdmxDocumentation(innerXml) {
  const xml = String(innerXml || '');
  if (!xml || !/Documentation/i.test(xml)) return null;
  const docMatch = xml.match(/<(?:\w+:)?Documentation\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Documentation>/i);
  if (!docMatch) return null;
  const docBody = docMatch[1];
  const summaryMatch = docBody.match(/<(?:\w+:)?Summary\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Summary>/i);
  const longMatch = docBody.match(/<(?:\w+:)?LongDescription\b[^>]*>([\s\S]*?)<\/(?:\w+:)?LongDescription>/i);
  const parts = [];
  if (summaryMatch) parts.push(stripHtmlTags(decodeXmlEntities(summaryMatch[1])));
  if (longMatch) parts.push(stripHtmlTags(decodeXmlEntities(longMatch[1])));
  const combined = parts.length > 0 ? parts.filter(Boolean).join(' - ') : stripHtmlTags(decodeXmlEntities(docBody));
  return combined ? combined.slice(0, 240) : null;
}

function extractXmlAnnotations(attrs, innerXml = '') {
  return {
    label: attrs['sap:label'] || null,
    heading: attrs['sap:heading'] || null,
    quickInfo: attrs['sap:quickinfo'] || null,
    documentation: extractEdmxDocumentation(innerXml)
  };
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
      const etOwnHeaderXml = etBody.replace(
        /<(?:\w+:)?(?:Key|Property|NavigationProperty)\b[\s\S]*?(?:\/>|<\/(?:\w+:)?(?:Key|Property|NavigationProperty)>)/gi,
        ''
      );
      const etAnn = extractXmlAnnotations(etAttrs, etOwnHeaderXml);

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
        const pAnn = extractXmlAnnotations(pa, propMatch[2] || '');
        properties.push({
          name: pa.Name,
          type: pa.Type,
          nullable: pa.Nullable !== 'false',
          maxLength: pa.MaxLength || null,
          precision: pa.Precision || null,
          scale: pa.Scale || null,
          label: pAnn.label,
          heading: pAnn.heading,
          quickInfo: pAnn.quickInfo,
          documentation: pAnn.documentation,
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
        const nAnn = extractXmlAnnotations(na, navMatch[2] || '');
        navigationProperties.push({
          name: na.Name,
          type: na.Type || null,
          relationship: na.Relationship || null,
          fromRole: na.FromRole || null,
          toRole: na.ToRole || null,
          partner: na.Partner || null,
          label: nAnn.label,
          documentation: nAnn.documentation
        });
      }

      entityTypes.push({
        namespace: ns,
        name: etAttrs.Name,
        fullName: `${ns}.${etAttrs.Name}`,
        baseType: etAttrs.BaseType || null,
        hasStream: etAttrs.HasStream === 'true',
        label: etAnn.label,
        heading: etAnn.heading,
        quickInfo: etAnn.quickInfo,
        documentation: etAnn.documentation,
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
      const ctOwnHeaderXml = ctBody.replace(
        /<(?:\w+:)?Property\b[\s\S]*?(?:\/>|<\/(?:\w+:)?Property>)/gi,
        ''
      );
      const ctAnn = extractXmlAnnotations(ctAttrs, ctOwnHeaderXml);
      const properties = [];
      const propRegex = /<(?:\w+:)?Property\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?Property>)/gi;
      let propMatch;
      while ((propMatch = propRegex.exec(ctBody)) !== null) {
        const pa = parseXmlAttributes(propMatch[1]);
        const pAnn = extractXmlAnnotations(pa, propMatch[2] || '');
        properties.push({
          name: pa.Name,
          type: pa.Type,
          nullable: pa.Nullable !== 'false',
          maxLength: pa.MaxLength || null,
          label: pAnn.label,
          heading: pAnn.heading,
          quickInfo: pAnn.quickInfo,
          documentation: pAnn.documentation
        });
      }
      complexTypes.push({
        namespace: ns,
        name: ctAttrs.Name,
        fullName: `${ns}.${ctAttrs.Name}`,
        label: ctAnn.label,
        heading: ctAnn.heading,
        quickInfo: ctAnn.quickInfo,
        documentation: ctAnn.documentation,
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

      const esRegex = /<(?:\w+:)?EntitySet\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?EntitySet>)/gi;
      let esMatch;
      while ((esMatch = esRegex.exec(ecBody)) !== null) {
        const esa = parseXmlAttributes(esMatch[1]);
        const esAnn = extractXmlAnnotations(esa, esMatch[2] || '');
        entitySets.push({
          name: esa.Name,
          entityType: esa.EntityType,
          label: esAnn.label,
          heading: esAnn.heading,
          quickInfo: esAnn.quickInfo,
          documentation: esAnn.documentation,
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
      entityType: es.entityType,
      ...(es.label ? { label: es.label } : {})
    })),
    entityTypeCount: parsedEdmx.entityTypes.length,
    entityTypes: parsedEdmx.entityTypes.slice(0, 20).map((et) => ({
      name: et.name,
      fullName: et.fullName,
      ...(et.label ? { label: et.label } : {}),
      ...(et.documentation ? { documentation: et.documentation.slice(0, 100) } : {}),
      keys: et.keys,
      propertyCount: et.properties.length,
      navigationPropertyCount: et.navigationProperties.length
    })),
    complexTypeCount: parsedEdmx.complexTypes.length,
    complexTypes: parsedEdmx.complexTypes.slice(0, 20).map((ct) => ({
      name: ct.name,
      ...(ct.label ? { label: ct.label } : {}),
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

function extractOpenApiSchemaSearchText(schemaOrOp, spec, seenRefs = new Set(), depth = 0) {
  if (!schemaOrOp || typeof schemaOrOp !== 'object' || depth > 2) return [];
  const pieces = [];
  if (typeof schemaOrOp.$ref === 'string' && schemaOrOp.$ref.startsWith('#/')) {
    if (seenRefs.has(schemaOrOp.$ref)) return pieces;
    seenRefs.add(schemaOrOp.$ref);
    const parts = schemaOrOp.$ref.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
    let target = spec;
    for (const part of parts) {
      target = target && typeof target === 'object' ? target[part] : undefined;
    }
    if (target) pieces.push(...extractOpenApiSchemaSearchText(target, spec, seenRefs, depth + 1));
    return pieces;
  }
  if (schemaOrOp.title) pieces.push(schemaOrOp.title);
  if (schemaOrOp.description) pieces.push(String(schemaOrOp.description).slice(0, 200));
  if (schemaOrOp['x-sap-shortText']) pieces.push(schemaOrOp['x-sap-shortText']);
  if (schemaOrOp.properties && typeof schemaOrOp.properties === 'object') {
    for (const [propName, propVal] of Object.entries(schemaOrOp.properties).slice(0, 50)) {
      pieces.push(propName);
      if (propVal?.title) pieces.push(propVal.title);
      if (propVal?.description) pieces.push(String(propVal.description).slice(0, 120));
    }
  }
  if (schemaOrOp.items) {
    pieces.push(...extractOpenApiSchemaSearchText(schemaOrOp.items, spec, seenRefs, depth + 1));
  }
  for (const key of ['allOf', 'oneOf', 'anyOf']) {
    if (Array.isArray(schemaOrOp[key])) {
      for (const sub of schemaOrOp[key].slice(0, 4)) {
        pieces.push(...extractOpenApiSchemaSearchText(sub, spec, seenRefs, depth + 1));
      }
    }
  }
  return pieces;
}

/**
 * Step 3a: Precision slice a single OpenAPI endpoint + recursively resolved $ref schemas.
 * Supports exact path lookup plus semantic/synonym ranked fallback when plain-English terms miss literal paths.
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
  const httpMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
  let matchedPath =
    Object.keys(paths).find((p) => p === cleanPath) ||
    Object.keys(paths).find((p) => p.toLowerCase() === cleanPath.toLowerCase());
  let effectiveMethod = cleanMethod;
  let fuzzyMatched = false;
  let matchReason = null;
  let candidatePaths = [];

  if (!matchedPath) {
    const queryInfo = expandSapQueryTerms(cleanPath);
    const scoredCandidates = [];

    for (const [pathKey, pathItem] of Object.entries(paths)) {
      if (!pathItem || typeof pathItem !== 'object') continue;
      for (const [mKey, op] of Object.entries(pathItem)) {
        const mLower = mKey.toLowerCase();
        if (!httpMethods.has(mLower) || !op || typeof op !== 'object') continue;

        let score = scoreFieldText(pathKey, queryInfo, {
          exactWeight: 60,
          tokenWeight: 24,
          synonymWeight: 38,
          subTokenWeight: 12
        });
        score += scoreFieldText(
          `${op.summary || ''} ${op.operationId || ''} ${(op.tags || []).join(' ')} ${(op.description || '').slice(0, 240)}`,
          queryInfo,
          { exactWeight: 40, tokenWeight: 18, synonymWeight: 28, subTokenWeight: 8 }
        );

        const schemaHints = [];
        for (const param of op.parameters || []) {
          if (param?.name) schemaHints.push(param.name);
          if (param?.description) schemaHints.push(String(param.description).slice(0, 100));
        }
        if (op.requestBody?.content) {
          for (const media of Object.values(op.requestBody.content).slice(0, 2)) {
            if (media?.schema) schemaHints.push(...extractOpenApiSchemaSearchText(media.schema, spec));
          }
        }
        for (const resp of Object.values(op.responses || {}).slice(0, 2)) {
          if (resp?.content) {
            for (const media of Object.values(resp.content).slice(0, 2)) {
              if (media?.schema) schemaHints.push(...extractOpenApiSchemaSearchText(media.schema, spec));
            }
          } else if (resp?.schema) {
            schemaHints.push(...extractOpenApiSchemaSearchText(resp.schema, spec));
          }
        }

        const uniqueSchemaText = Array.from(new Set(schemaHints)).join(' ').slice(0, 2500);
        if (uniqueSchemaText) {
          score += scoreFieldText(uniqueSchemaText, queryInfo, {
            exactWeight: 30,
            tokenWeight: 14,
            synonymWeight: 24,
            subTokenWeight: 6
          });
        }

        if (score > 0 && mLower === cleanMethod) {
          score += 12;
        }
        scoredCandidates.push({
          method: mLower.toUpperCase(),
          path: pathKey,
          summary: op.summary || op.operationId || '',
          score
        });
      }
    }

    scoredCandidates.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
    const positive = scoredCandidates.filter((c) => c.score > 0);
    candidatePaths = (positive.length > 0 ? positive : scoredCandidates).slice(0, 10);

    if (positive.length > 0) {
      matchedPath = positive[0].path;
      const pathObj = paths[matchedPath] || {};
      effectiveMethod = pathObj[cleanMethod] ? cleanMethod : positive[0].method.toLowerCase();
      fuzzyMatched = true;
      matchReason = `Semantic/synonym match for "${cleanPath}" -> ${effectiveMethod.toUpperCase()} ${matchedPath}`;
    } else {
      return {
        ok: false,
        found: false,
        sourceUrl: res.url,
        requestedPath: cleanPath,
        requestedMethod: cleanMethod.toUpperCase(),
        message: `Path "${cleanPath}" not found in OpenAPI spec.`,
        candidatePaths
      };
    }
  }

  const pathItem = paths[matchedPath];
  const operation = pathItem[effectiveMethod];
  if (!operation) {
    const availableMethods = Object.keys(pathItem).filter((k) => httpMethods.has(k.toLowerCase()));
    return {
      ok: false,
      found: false,
      sourceUrl: res.url,
      requestedPath: matchedPath,
      requestedMethod: effectiveMethod.toUpperCase(),
      message: `Method ${effectiveMethod.toUpperCase()} is not defined on "${matchedPath}".`,
      availableMethods: availableMethods.map((m) => m.toUpperCase()),
      candidatePaths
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
    fuzzyMatched,
    ...(fuzzyMatched ? { requestedPath: cleanPath, matchReason, candidatePaths } : {}),
    specType: 'openapi-endpoint-slice',
    sourceUrl: res.url,
    cacheHit: res.cacheHit,
    fetchedAt: res.fetchedAt,
    apiTitle: spec.info?.title || '',
    apiVersion: spec.info?.version || '',
    servers: spec.servers || (spec.host ? [{ url: `https://${spec.host}${spec.basePath || ''}` }] : []),
    method: effectiveMethod.toUpperCase(),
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
  let matchedName =
    Object.keys(schemas).find((k) => k === cleanName) ||
    Object.keys(schemas).find((k) => k.toLowerCase() === cleanName.toLowerCase());
  let fuzzyMatched = false;
  let candidateSchemas = [];

  if (!matchedName) {
    const queryInfo = expandSapQueryTerms(cleanName);
    const scored = Object.entries(schemas).map(([name, schemaObj]) => {
      let score = scoreFieldText(name, queryInfo, {
        exactWeight: 60,
        tokenWeight: 24,
        synonymWeight: 38,
        subTokenWeight: 12
      });
      const schemaText = extractOpenApiSchemaSearchText(schemaObj, spec).join(' ').slice(0, 2000);
      if (schemaText) {
        score += scoreFieldText(schemaText, queryInfo, {
          exactWeight: 35,
          tokenWeight: 16,
          synonymWeight: 26,
          subTokenWeight: 8
        });
      }
      return { name, title: schemaObj?.title || '', score };
    });

    scored.sort((a, b) => b.score - a.score || a.name.length - b.name.length);
    const positive = scored.filter((s) => s.score > 0);
    candidateSchemas = (positive.length > 0 ? positive : scored).slice(0, 10);

    if (positive.length > 0) {
      matchedName = positive[0].name;
      fuzzyMatched = true;
    } else {
      return {
        ok: false,
        found: false,
        sourceUrl: res.url,
        requestedSchema: cleanName,
        candidateSchemas: candidateSchemas.map((c) => c.name),
        message: `Schema "${cleanName}" not found.`
      };
    }
  }

  const targetSchema = schemas[matchedName];
  const resolvedRefs = {};
  collectRefs(targetSchema, spec, resolvedRefs, 0, 3);

  const payload = {
    ok: true,
    found: true,
    fuzzyMatched,
    ...(fuzzyMatched ? { requestedSchema: cleanName, candidateSchemas } : {}),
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
  const rawHint = p.label || p.heading || p.quickInfo || '';
  const cleanHint = rawHint ? String(rawHint).replace(/\s+/g, ' ').trim().slice(0, 40) : '';
  const hintSuffix =
    cleanHint && cleanHint.toLowerCase() !== String(p.name || '').toLowerCase() ? ` [${cleanHint}]` : '';
  return `${p.name}:${typeWithLen}${nonNullMark}${hintSuffix}`;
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
  const propRegex = /<(?:\w+:)?Property\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?Property>)/gi;
  let propMatch;
  while ((propMatch = propRegex.exec(snippet)) !== null && properties.length < 60) {
    const pa = parseXmlAttributes(propMatch[1]);
    if (pa.Name) {
      const pAnn = extractXmlAnnotations(pa, propMatch[2] || '');
      properties.push(
        formatCompactProperty({
          name: pa.Name,
          type: pa.Type,
          maxLength: pa.MaxLength || null,
          nullable: pa.Nullable !== 'false',
          label: pAnn.label,
          heading: pAnn.heading,
          quickInfo: pAnn.quickInfo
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

function buildCompactSchemaFromEntity(entityOrComplex, prioritizedPropNames = []) {
  if (!entityOrComplex) return null;
  const allProps = entityOrComplex.properties || [];
  const keySet = new Set(entityOrComplex.keys || []);
  const prioritySet = new Set(prioritizedPropNames);

  // Always preserve keys and query-matched properties at the front before capping at 60
  const orderedProps = [
    ...allProps.filter((p) => prioritySet.has(p.name) || keySet.has(p.name)),
    ...allProps.filter((p) => !prioritySet.has(p.name) && !keySet.has(p.name))
  ];

  const compact = {
    name: entityOrComplex.name,
    fullName: entityOrComplex.fullName || entityOrComplex.name,
    ...(entityOrComplex.label ? { label: entityOrComplex.label } : {}),
    ...(entityOrComplex.documentation ? { documentation: entityOrComplex.documentation.slice(0, 140) } : {}),
    keys: entityOrComplex.keys || [],
    properties: orderedProps.slice(0, 60).map(formatCompactProperty),
    ...(allProps.length > 60 ? { totalProperties: allProps.length, propertiesTruncated: true } : {}),
    navigationProperties: (entityOrComplex.navigationProperties || []).slice(0, 25).map((n) => n.name)
  };
  return compact;
}

function scoreEdmxEntityCandidate(candidate, queryInfo, relatedSets = []) {
  let score = 0;
  const reasons = [];

  const nameScore = scoreFieldText(candidate.name || '', queryInfo, {
    exactWeight: 70,
    tokenWeight: 30,
    synonymWeight: 48,
    subTokenWeight: 14
  });
  if (nameScore > 0) {
    score += nameScore;
    reasons.push(`name:${candidate.name}`);
  }

  const labelText = [candidate.label, candidate.heading, candidate.quickInfo, candidate.documentation]
    .filter(Boolean)
    .join(' ');
  if (labelText) {
    const lblScore = scoreFieldText(labelText, queryInfo, {
      exactWeight: 55,
      tokenWeight: 26,
      synonymWeight: 38,
      subTokenWeight: 12
    });
    if (lblScore > 0) {
      score += lblScore;
      reasons.push(`label:"${(candidate.label || candidate.documentation || '').slice(0, 50)}"`);
    }
  }

  for (const es of relatedSets) {
    const esText = `${es.name || ''} ${es.label || ''} ${es.documentation || ''}`.trim();
    const esScore = scoreFieldText(esText, queryInfo, {
      exactWeight: 55,
      tokenWeight: 24,
      synonymWeight: 36,
      subTokenWeight: 10
    });
    if (esScore > 0) {
      score += Math.round(esScore * 0.8);
      reasons.push(`entitySet:${es.name}`);
    }
  }

  const matchedProperties = [];
  let propBoostTotal = 0;
  for (const prop of candidate.properties || []) {
    const pNameScore = scoreFieldText(prop.name || '', queryInfo, {
      exactWeight: 50,
      tokenWeight: 22,
      synonymWeight: 40,
      subTokenWeight: 10
    });
    const pAnnText = [prop.label, prop.heading, prop.quickInfo, prop.documentation].filter(Boolean).join(' ');
    const pAnnScore = pAnnText
      ? scoreFieldText(pAnnText, queryInfo, {
          exactWeight: 48,
          tokenWeight: 24,
          synonymWeight: 36,
          subTokenWeight: 10
        })
      : 0;
    const bestPropScore = pNameScore + pAnnScore;
    if (bestPropScore > 0) {
      matchedProperties.push({
        name: prop.name,
        formatted: formatCompactProperty(prop),
        score: bestPropScore
      });
      propBoostTotal += Math.min(bestPropScore, 65);
    }
  }

  matchedProperties.sort((a, b) => b.score - a.score);
  score += Math.min(propBoostTotal, 180);

  for (const nav of candidate.navigationProperties || []) {
    const nScore = scoreFieldText(`${nav.name || ''} ${nav.label || ''}`, queryInfo, {
      exactWeight: 35,
      tokenWeight: 16,
      synonymWeight: 24,
      subTokenWeight: 8
    });
    if (nScore > 0) score += Math.min(nScore, 30);
  }

  if (matchedProperties.length > 0) {
    reasons.push(`properties:[${matchedProperties.slice(0, 3).map((m) => m.formatted).join(', ')}]`);
  }

  return { score, matchedProperties, reasons };
}

function buildEdmxSliceFromParsed(parsed, cleanName, meta = {}) {
  const targetLower = cleanName.toLowerCase();
  const shortLower = targetLower.includes('.') ? targetLower.split('.').pop() : targetLower;

  // Step 1: Exact name / EntitySet match (fast path)
  let matchedEntitySet = parsed.entitySets.find(
    (es) => es.name.toLowerCase() === targetLower || es.name.toLowerCase() === shortLower
  );

  let entityTypeLookup = shortLower;
  if (matchedEntitySet?.entityType) {
    entityTypeLookup = matchedEntitySet.entityType.split('.').pop().toLowerCase();
  }

  let matchedEntityType = parsed.entityTypes.find(
    (et) =>
      et.name.toLowerCase() === entityTypeLookup ||
      et.fullName.toLowerCase() === targetLower ||
      et.name.toLowerCase() === shortLower
  );

  let matchedComplexType = !matchedEntityType
    ? parsed.complexTypes.find(
        (ct) => ct.name.toLowerCase() === shortLower || ct.fullName.toLowerCase() === targetLower
      )
    : null;

  let matchedAction =
    !matchedEntityType && !matchedComplexType
      ? parsed.actionsAndFunctions.find((af) => af.name.toLowerCase() === shortLower)
      : null;

  let fuzzyMatched = false;
  let matchReason = null;
  let matchedProperties = [];
  let candidateMatches = [];
  let secondaryMatch = null;

  // Step 2: Semantic / SAP label / synonym ranked candidate fallback on literal miss
  if (!matchedEntityType && !matchedComplexType && !matchedAction) {
    const queryInfo = expandSapQueryTerms(cleanName);
    const ranked = [];

    for (const et of parsed.entityTypes) {
      const relSets = parsed.entitySets.filter(
        (es) => es.entityType === et.fullName || es.entityType.endsWith(`.${et.name}`)
      );
      const evalRes = scoreEdmxEntityCandidate(et, queryInfo, relSets);
      ranked.push({
        kind: 'EntityType',
        name: et.name,
        entitySet: relSets[0]?.name || null,
        label: et.label || relSets[0]?.label || null,
        score: evalRes.score + (evalRes.score > 0 ? 8 : 0),
        matchedProperties: evalRes.matchedProperties,
        reasons: evalRes.reasons,
        ref: et,
        relSets
      });
    }

    for (const ct of parsed.complexTypes) {
      const evalRes = scoreEdmxEntityCandidate(ct, queryInfo, []);
      ranked.push({
        kind: 'ComplexType',
        name: ct.name,
        entitySet: null,
        label: ct.label || null,
        score: evalRes.score,
        matchedProperties: evalRes.matchedProperties,
        reasons: evalRes.reasons,
        ref: ct,
        relSets: []
      });
    }

    for (const af of parsed.actionsAndFunctions) {
      const afScore = scoreFieldText(`${af.name} ${af.entitySet || ''}`, queryInfo, {
        exactWeight: 55,
        tokenWeight: 22,
        synonymWeight: 32,
        subTokenWeight: 10
      });
      ranked.push({
        kind: af.kind || 'FunctionImport',
        name: af.name,
        entitySet: af.entitySet || null,
        label: null,
        score: afScore,
        matchedProperties: [],
        reasons: afScore > 0 ? [`action:${af.name}`] : [],
        ref: af,
        relSets: []
      });
    }

    ranked.sort((a, b) => b.score - a.score || a.name.length - b.name.length);
    const positive = ranked.filter((r) => r.score > 0);

    candidateMatches = (positive.length > 0 ? positive : ranked).slice(0, 8).map((c) => ({
      name: c.name,
      kind: c.kind,
      entitySet: c.entitySet,
      ...(c.label ? { label: c.label } : {}),
      score: c.score,
      ...(c.matchedProperties.length > 0
        ? { matchedProperties: c.matchedProperties.slice(0, 5).map((m) => m.formatted) }
        : {})
    }));

    if (positive.length === 0) {
      return {
        ok: false,
        found: false,
        specType: 'edmx-entity-slice',
        sourceUrl: meta.sourceUrl || '',
        requestedEntity: cleanName,
        candidateMatches,
        message: `No EntityType, EntitySet, ComplexType, or Action matching "${cleanName}" was found in EDMX.`
      };
    }

    const winner = positive[0];
    fuzzyMatched = true;
    matchedProperties = winner.matchedProperties.map((m) => m.formatted);
    matchReason = `Matched ${winner.kind} "${winner.name}" via ${winner.reasons.join('; ') || 'semantic score'}`;

    if (winner.kind === 'EntityType') {
      matchedEntityType = winner.ref;
      matchedEntitySet = winner.relSets[0] || null;
    } else if (winner.kind === 'ComplexType') {
      matchedComplexType = winner.ref;
    } else {
      matchedAction = winner.ref;
    }

    // Automatically include compact schema for 2nd highest-scoring candidate when strongly relevant
    if (positive.length > 1 && positive[1].score >= Math.max(15, Math.floor(winner.score * 0.45))) {
      const runnerUp = positive[1];
      if (runnerUp.kind === 'EntityType' || runnerUp.kind === 'ComplexType') {
        secondaryMatch = {
          kind: runnerUp.kind,
          entitySet: runnerUp.entitySet,
          score: runnerUp.score,
          matchedProperties: runnerUp.matchedProperties.slice(0, 5).map((m) => m.formatted),
          compactSchema: buildCompactSchemaFromEntity(
            runnerUp.ref,
            runnerUp.matchedProperties.map((m) => m.name)
          )
        };
      }
    }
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

  const prioritizedPropNames = matchedProperties.map((formatted) => formatted.split(':')[0]);

  return {
    ok: true,
    found: true,
    fuzzyMatched,
    ...(fuzzyMatched
      ? {
          requestedEntity: cleanName,
          matchReason,
          matchedProperties: matchedProperties.slice(0, 10),
          candidateMatches,
          ...(secondaryMatch ? { secondaryMatch } : {})
        }
      : {}),
    specType: 'edmx-entity-slice',
    sourceUrl: meta.sourceUrl || '',
    cacheHit: Boolean(meta.cacheHit),
    fetchedAt: meta.fetchedAt || null,
    entitySet: matchedEntitySet || relatedEntitySets[0] || null,
    relatedEntitySets,
    compactSchema: buildCompactSchemaFromEntity(matchedEntityType || matchedComplexType, prioritizedPropNames),
    entityType: matchedEntityType || null,
    complexType: matchedComplexType || null,
    actionOrFunction: matchedAction || null,
    referencedComplexTypes,
    referencedAssociations
  };
}

/**
 * Pure helper for slicing a parsed/raw EDMX XML string by exact or plain-English/label query.
 */
export function sliceEdmxFromXml(xmlText, entityName, meta = {}) {
  const cleanName = String(entityName || '').trim();
  if (!cleanName) {
    throw new Error('sliceEdmxFromXml requires a non-empty "entityName".');
  }
  const parsed = parseEdmx(String(xmlText || ''));
  return buildEdmxSliceFromParsed(parsed, cleanName, meta);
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
  const payload = buildEdmxSliceFromParsed(parsed, cleanName, {
    sourceUrl: res.url,
    cacheHit: res.cacheHit,
    fetchedAt: res.fetchedAt
  });

  if (payload.ok) {
    const sliceBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    payload.stats = {
      rawBytes: res.byteLength,
      sliceBytes,
      reductionPercent: res.byteLength > 0 ? Number((((res.byteLength - sliceBytes) / res.byteLength) * 100).toFixed(1)) : 0
    };
  }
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

  return normalizeSapIdentifiers(md);
}

/**
 * Cleans an extracted Help table and ranks/filters matching rows BEFORE applying maxRows truncation
 * when queryText is provided. Preserves all rows when totalRows <= maxRows.
 */
export function rankAndSliceHelpTable(table, queryText = '', maxRows = 40) {
  const cleanCell = (val) => normalizeSapIdentifiers(String(val ?? '').replace(/\s+/g, ' ').trim());
  const headers = (table?.headers || []).map(cleanCell);
  const rawRows = (table?.rows || []).map((row) => (Array.isArray(row) ? row.map(cleanCell) : [cleanCell(row)]));
  const totalRows = table?.totalRows ? Math.max(table.totalRows, rawRows.length) : rawRows.length;

  const queryInfo = queryText ? expandSapQueryTerms(queryText) : null;
  const meaningfulTokens = queryInfo
    ? queryInfo.originalTokens.filter((t) => t.length >= 2)
    : [];
  const hasQuery = Boolean(meaningfulTokens.length > 0 || (queryInfo && queryInfo.expandedTechnicalTerms.length > 0));

  let matchedRowsCount = 0;
  let orderedRows = rawRows;

  if (hasQuery && rawRows.length > 0) {
    const scored = rawRows.map((row, idx) => {
      const rowText = row.join(' ');
      const rowLower = rowText.toLowerCase();
      let score = scoreFieldText(rowText, queryInfo, {
        exactWeight: 60,
        tokenWeight: 26,
        synonymWeight: 32,
        subTokenWeight: 10
      });
      for (const tok of meaningfulTokens) {
        if (rowLower.includes(tok)) score += 12;
      }
      if (score > 0) matchedRowsCount += 1;
      return { row, idx, score };
    });

    // Only reorder when table exceeds maxRows so small-to-medium tables keep exact SAP document order
    if (rawRows.length > maxRows && matchedRowsCount > 0) {
      scored.sort((a, b) => {
        if ((b.score > 0) !== (a.score > 0)) return b.score > 0 ? 1 : -1;
        if (b.score !== a.score) return b.score - a.score;
        return a.idx - b.idx;
      });
      orderedRows = scored.map((s) => s.row);
    }
  }

  const slicedRows = orderedRows.slice(0, maxRows);
  const includedRows = slicedRows.length;
  const rowsTruncated = totalRows > includedRows;

  return {
    ...(table?.pageTitle ? { pageTitle: table.pageTitle } : {}),
    ...(table?.sourceUrl ? { sourceUrl: table.sourceUrl } : {}),
    ...(table?.technicalEntityName ? { technicalEntityName: table.technicalEntityName } : {}),
    headers,
    rows: slicedRows,
    totalRows,
    includedRows,
    rowsTruncated,
    ...(hasQuery ? { matchedRowsCount, filteredByQuery: rawRows.length > maxRows && matchedRowsCount > 0 } : {})
  };
}

function extractHelpArtifacts(htmlBody, baseUrl) {
  const cleanSelf = stripFragment(baseUrl);

  // 1. Code / HTTP payload blocks
  const codeBlocks = [];
  const preRegex = /<pre[^>]*>([\s\S]*?)<\/pre>/gi;
  let preMatch;
  while ((preMatch = preRegex.exec(htmlBody)) !== null && codeBlocks.length < 4) {
    const text = normalizeSapIdentifiers(cleanPreCode(preMatch[1]));
    if (text.length >= 10) {
      codeBlocks.push(sliceAtWordBoundary(text, 750).text);
    }
  }

  // 2. HTML Tables (parse all rows without premature 35-row cutoff so ranking runs before truncation)
  const tables = [];
  const tblRegex = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tblMatch;
  while ((tblMatch = tblRegex.exec(htmlBody)) !== null && tables.length < 6) {
    const rows = [];
    const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;
    while ((trMatch = trRegex.exec(tblMatch[1])) !== null && rows.length < 250) {
      const cells = [];
      const cellRegex = /<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi;
      let cMatch;
      while ((cMatch = cellRegex.exec(trMatch[1])) !== null) {
        const cleaned = stripHtmlTags(cMatch[1]);
        cells.push(cleaned.length > 260 ? `${sliceAtWordBoundary(cleaned, 255).text}...` : cleaned);
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length >= 2) {
      const dataRows = rows.slice(1);
      tables.push({
        headers: rows[0],
        rows: dataRows,
        totalRows: dataRows.length,
        includedRows: dataRows.length,
        rowsTruncated: false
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
    if (/\/link-disclaimer\b|\.(?:xlsx?|pdf|zip|csv)(?:$|\?)/i.test(resolved.url)) continue;
    const title = stripHtmlTags(linkMatch[2]);
    if (!title || /^https?:\/\//i.test(title)) continue;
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
      const tableFilterQuery = `${followQuery || ''} ${sectionQuery || ''}`.trim();
      for (const tbl of page.tables) {
        if (allTables.length < 6) {
          allTables.push(
            rankAndSliceHelpTable(
              {
                ...tbl,
                sourceUrl: page.sourceUrl,
                pageTitle: page.title,
                technicalEntityName: page.technicalEntityName || null
              },
              tableFilterQuery,
              40
            )
          );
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

  // Allocate budget cleanly across traversed depths without breaking words/identifiers
  const perPageBudget = Math.max(700, Math.floor(charBudget / Math.max(traversedPages.length, 1)));
  let anyPageExcerptTruncated = false;
  const combinedParts = traversedPages.map((tp) => {
    const header = `[Depth ${tp.depth}] ${tp.title} (${tp.url})`;
    const cutRes = sliceAtWordBoundary(tp.excerpt, perPageBudget);
    if (cutRes.truncated) anyPageExcerptTruncated = true;
    const body = cutRes.truncated ? `${cutRes.text} ... [section excerpt truncated at word boundary]` : cutRes.text;
    return `${header}\n${body}`;
  });
  const combinedRaw = combinedParts.join('\n\n---\n\n');
  const finalCut = sliceAtWordBoundary(combinedRaw, charBudget);
  const budgetTruncated = finalCut.truncated;
  const anyTableTruncated = allTables.some((t) => t.rowsTruncated);
  const truncated = budgetTruncated || anyPageExcerptTruncated || anyTableTruncated;

  const nextOutlineHeadings = (traversedPages[0]?.outline || [])
    .map((o) => o.heading)
    .filter((h) => h && h.toLowerCase() !== 'overview')
    .slice(0, 3);
  const continuationHint =
    nextOutlineHeadings.length > 0
      ? `Pass sectionQuery="${nextOutlineHeadings[0]}" or followQuery="<keyword>" to fetch remaining sections/rows.`
      : 'Pass sectionQuery="<heading>" or followQuery="<keyword>" to target specific rows or sections.';

  const contentSlice = budgetTruncated
    ? `${finalCut.text}\n\n... [Truncated cleanly at word boundary (${finalCut.text.length}/${combinedRaw.length} chars). ${continuationHint}]`
    : combinedRaw;

  const truncationReasons = [];
  if (budgetTruncated || anyPageExcerptTruncated) {
    truncationReasons.push(
      budgetTruncated
        ? `Combined Help text (${combinedRaw.length} chars) exceeded maxChars budget (${charBudget}). ${continuationHint}`
        : `Section excerpt clipped cleanly at perPageBudget (${perPageBudget} chars). ${continuationHint}`
    );
  }
  for (const tbl of allTables) {
    if (tbl.rowsTruncated) {
      truncationReasons.push(
        `Table on "${tbl.pageTitle || 'Help topic'}" truncated (${tbl.includedRows}/${tbl.totalRows} rows included). ${continuationHint}`
      );
    }
  }
  if (remainingLinks.length > 0) {
    truncationReasons.push(
      `${remainingLinks.length} child links were not followed (depth <= ${maxDepth}, maxChildPages <= ${perHopLimit}, maxPages = ${MAX_TOTAL_PAGES})`
    );
  }

  const truncationDetails = {
    contentTruncated: budgetTruncated || anyPageExcerptTruncated,
    tablesTruncated: anyTableTruncated,
    charBudget,
    rawContentChars: combinedRaw.length,
    pagesTraversed: traversedPages.length,
    maxTotalPages: MAX_TOTAL_PAGES,
    maxDepth,
    maxChildPages: perHopLimit,
    unfollowedChildLinksCount: remainingLinks.length,
    suggestedSectionQueries: nextOutlineHeadings,
    reason: truncationReasons.length > 0 ? truncationReasons.join('; ') : null
  };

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
    truncationDetails,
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
      unfollowedChildLinksCount: 0,
      unfollowedChildLinks: [],
      truncationNotes: []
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
  const unfollowedLinkMap = new Map();
  const truncationNoteSet = new Set();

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
      if (cs.propertiesTruncated && cs.totalProperties) {
        truncationNoteSet.add(
          `Entity ${out.entitySet?.name || cs.name} has ${cs.totalProperties} properties; compactSchema includes top 60.`
        );
      }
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
        for (const cl of out.childLinks) {
          if (cl?.url && cl?.title && !unfollowedLinkMap.has(cl.url) && unfollowedLinkMap.size < 8) {
            unfollowedLinkMap.set(cl.url, { title: cl.title, url: cl.url });
          }
        }
      }
      if (out.truncated || out.truncationDetails?.contentTruncated) {
        truncationNoteSet.add(
          out.truncationDetails?.reason ||
            `Help page "${out.title || out.sourceUrl}" was truncated at maxChars/maxChildPages budget.`
        );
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

  spec.completeness.unfollowedChildLinks = Array.from(unfollowedLinkMap.values());
  spec.completeness.truncationNotes = Array.from(truncationNoteSet);
  spec.completeness.missingParts = Array.from(missingSet);
  spec.completeness.status =
    spec.completeness.missingParts.length === 0 &&
    (hasEdmxOrOpenApiSpec || (hasApiDetails && hasHelpSlice && (spec.operations.length > 0 || spec.entities.length > 0)))
      ? 'complete'
      : 'partial';

  return spec;
}

// ---------------------------------------------------------------------------
// Wirepack Python Contract Generator (Deterministic FieldContract + DecisionSpec)
// ---------------------------------------------------------------------------

const SAP_PADDED_ID_NAMES = new Set([
  'salesorder',
  'salesorderitem',
  'soldtoparty',
  'shiptoparty',
  'billtoparty',
  'payerparty',
  'customer',
  'supplier',
  'vendor',
  'businesspartner',
  'invoicingparty',
  'material',
  'product',
  'billingdocument',
  'purchaseorder',
  'purchaseorderitem',
  'deliverydocument',
  'companycode',
  'plant',
  'storagelocation',
  'costcenter',
  'profitcenter',
  'glaccount',
  'fiscalyear',
  'accountingdocument',
  'controllingarea',
  'salesorganization',
  'purchasingorganization',
  'distributionchannel',
  'division'
]);

const SAP_ID_SUFFIX_RE =
  /(?:Order|Party|Customer|Supplier|Vendor|Partner|Material|Product|Document|CompanyCode|Plant|Account|Number|Code|ID)$/i;

const SAP_DECIMAL_NAME_RE =
  /(?:Amount|NetAmount|GrossAmount|TaxAmount|Price|Cost|Value|Quantity|Qty|Rate|Discount|Weight|Volume)$/i;

function parseCompactPropertySpec(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line) return null;
  // Matches e.g. "SoldToParty:String(10)! [Sold-to Party]" or "TotalNetAmount:Decimal(15,2)"
  const match = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*([A-Za-z0-9_.]+)(?:\(([^)]+)\))?(!?)(?:\s+\[([^\]]+)\])?$/);
  if (!match) {
    return { name: line.split(':')[0].trim(), type: 'Edm.String', nullable: true, maxLength: null, scale: null, label: null };
  }
  const [, name, rawType, lenOrPrec, bang, label] = match;
  let maxLength = null;
  let precision = null;
  let scale = null;
  if (lenOrPrec) {
    const parts = lenOrPrec.split(',').map((s) => Number(s.trim()));
    if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      precision = parts[0];
      scale = parts[1];
    } else if (parts.length === 1 && Number.isFinite(parts[0])) {
      maxLength = parts[0];
    }
  }
  const fullType = rawType.startsWith('Edm.') || rawType.includes('.') ? rawType : `Edm.${rawType}`;
  return {
    name,
    type: fullType,
    nullable: bang !== '!',
    maxLength,
    precision,
    scale,
    label: label || null
  };
}

function normalizePropertyEntry(rawProp, { isKey = false, requiredOverride = false } = {}) {
  if (!rawProp) return null;
  const parsed = typeof rawProp === 'string' ? parseCompactPropertySpec(rawProp) : rawProp;
  if (!parsed || !parsed.name) return null;

  const rawType = String(parsed.type || parsed.edmType || 'Edm.String');
  const shortType = rawType.replace(/^Edm\./i, '');
  const lowerType = shortType.toLowerCase();
  const maxLenNum = parsed.maxLength !== null && parsed.maxLength !== undefined ? Number(parsed.maxLength) : null;
  const maxLength = Number.isFinite(maxLenNum) && maxLenNum > 0 ? maxLenNum : null;
  const scaleNum = parsed.scale !== null && parsed.scale !== undefined ? Number(parsed.scale) : null;
  const parsedScale = Number.isFinite(scaleNum) && scaleNum >= 0 ? scaleNum : null;

  const required = Boolean(isKey || parsed.nullable === false || parsed.required === true || requiredOverride);
  const sapLabel = parsed.label || parsed.heading || parsed.quickInfo || null;
  const nameLower = parsed.name.toLowerCase();

  let kind = 'str';
  let preserveLeadingZeros = false;
  let int64Protected = false;
  let numericType = null;
  let scale = null;
  let reason = 'Standard field';

  if (lowerType === 'boolean' || lowerType === 'bool') {
    kind = 'bool';
    reason = 'SAP Boolean flag';
  } else if (lowerType === 'int64' || (lowerType === 'integer' && parsed.format === 'int64')) {
    kind = 'int';
    int64Protected = true;
    numericType = 'Int64';
    reason = '64-bit integer protected against JS float precision loss';
  } else if (lowerType === 'int16' || lowerType === 'int32' || lowerType === 'byte' || lowerType === 'sbyte' || lowerType === 'integer') {
    kind = 'int';
    numericType = 'Int';
    reason = 'Exact integer property';
  } else if (
    lowerType === 'decimal' ||
    lowerType === 'double' ||
    lowerType === 'single' ||
    lowerType === 'number' ||
    parsed.format === 'decimal' ||
    (lowerType === 'string' && parsed.format === 'decimal')
  ) {
    kind = lowerType === 'string' ? 'dec_str' : 'dec';
    numericType = 'Decimal';
    scale = parsedScale ?? 2;
    reason = 'Exact Decimal contract for monetary/quantity precision';
  } else if (
    lowerType === 'string' &&
    (SAP_PADDED_ID_NAMES.has(nameLower) ||
      (SAP_ID_SUFFIX_RE.test(parsed.name) && (maxLength === null || maxLength <= 18)) ||
      (isKey && (maxLength === null || maxLength <= 18)))
  ) {
    kind = 'str';
    preserveLeadingZeros = true;
    reason = `Zero-padded SAP identifier${maxLength ? ` (width ${maxLength})` : ''}`;
  } else if (lowerType === 'string' && SAP_DECIMAL_NAME_RE.test(parsed.name)) {
    kind = 'dec_str';
    numericType = 'Decimal';
    scale = parsedScale ?? 2;
    reason = 'Decimal string representation preserved as exact Decimal';
  } else if (lowerType.startsWith('date') || lowerType === 'time') {
    kind = 'str';
    reason = 'SAP temporal field preserved verbatim';
  } else if (maxLength) {
    reason = `Bounded string (maxLength=${maxLength})`;
  }

  return {
    name: parsed.name,
    kind,
    sapType: rawType,
    preserve_leading_zeros: preserveLeadingZeros,
    max_length: maxLength,
    numeric_type: numericType,
    scale,
    int64_protected: int64Protected,
    required,
    isKey: Boolean(isKey),
    sapLabel,
    reason
  };
}

function collectOpenApiSchemaProperties(schemaObj, seen = new WeakSet(), depth = 0) {
  const out = [];
  if (!schemaObj || typeof schemaObj !== 'object' || depth > 2 || seen.has(schemaObj)) return out;
  seen.add(schemaObj);
  const reqSet = new Set(Array.isArray(schemaObj.required) ? schemaObj.required : []);
  if (schemaObj.properties && typeof schemaObj.properties === 'object') {
    for (const [propName, propDef] of Object.entries(schemaObj.properties)) {
      if (!propDef || typeof propDef !== 'object') continue;
      out.push({
        name: propName,
        type: propDef.type || 'string',
        format: propDef.format || null,
        maxLength: propDef.maxLength || null,
        nullable: propDef.nullable !== undefined ? propDef.nullable : !reqSet.has(propName),
        required: reqSet.has(propName),
        label: propDef.title || (propDef.description ? String(propDef.description).slice(0, 60) : null)
      });
    }
  }
  for (const key of ['allOf', 'oneOf', 'anyOf']) {
    if (Array.isArray(schemaObj[key])) {
      for (const sub of schemaObj[key]) {
        out.push(...collectOpenApiSchemaProperties(sub, seen, depth + 1));
      }
    }
  }
  return out;
}

function pyStr(value) {
  return JSON.stringify(String(value ?? ''));
}

function pyList(items) {
  return `[${items.map((item) => pyStr(item)).join(', ')}]`;
}

/**
 * Generates a deterministic wirepack Python FieldContract + OutputKeyMap + DecisionSpec contract
 * from live SAP tool evidence and codingSpec (zero LLM tokens required).
 */
export function buildWirepackContractFromEvidence(toolEvidence = [], codingSpec = null) {
  const effectiveCodingSpec = codingSpec || buildCodingSpecFromEvidence(toolEvidence);
  const propMap = new Map();
  const keySet = new Set();
  const queryMatchedSet = new Set();
  let targetName = effectiveCodingSpec.apiName || effectiveCodingSpec.title || 'SAP_API_Entity';
  let entityType = null;

  const upsertProp = (normalized) => {
    if (!normalized || !normalized.name) return;
    const prev = propMap.get(normalized.name);
    if (!prev) {
      propMap.set(normalized.name, normalized);
      return;
    }
    // Prefer richer typed definitions (e.g. EDMX/OpenAPI types) over Help-table string fallbacks
    const prevIsFallback = prev.sapType === 'Edm.String' && !prev.max_length && !prev.numeric_type;
    const nextIsRich = normalized.sapType !== 'Edm.String' || normalized.max_length || normalized.numeric_type;
    propMap.set(normalized.name, {
      ...(prevIsFallback && nextIsRich ? normalized : prev),
      isKey: prev.isKey || normalized.isKey,
      required: prev.required || normalized.required,
      sapLabel: prev.sapLabel || normalized.sapLabel,
      preserve_leading_zeros: prev.preserve_leading_zeros || normalized.preserve_leading_zeros
    });
  };

  for (const item of toolEvidence || []) {
    const toolName = item.tool || item.toolName;
    const out = item.output || item.sliceData;
    if (!out || typeof out !== 'object' || out.requiresAuth) continue;

    if (toolName === 'slice_edmx_entity' && out.found) {
      targetName = out.entitySet?.name || out.entityType?.name || out.complexType?.name || targetName;
      entityType = out.entityType?.fullName || out.complexType?.fullName || out.entityType?.name || entityType;

      for (const k of out.entityType?.keys || out.compactSchema?.keys || []) {
        keySet.add(k);
      }
      for (const mp of out.matchedProperties || []) {
        const mName = String(mp).split(':')[0].trim();
        if (mName) queryMatchedSet.add(mName);
      }

      const rawEntityProps = out.entityType?.properties || out.complexType?.properties || [];
      for (const p of rawEntityProps) {
        upsertProp(normalizePropertyEntry(p, { isKey: keySet.has(p.name) }));
      }
      for (const cp of out.compactSchema?.properties || []) {
        const parsed = parseCompactPropertySpec(cp);
        if (parsed) upsertProp(normalizePropertyEntry(parsed, { isKey: keySet.has(parsed.name) }));
      }
    }

    if (toolName === 'slice_openapi_endpoint' && out.found) {
      targetName = `${out.method} ${out.path}`;
      entityType = out.path;
      for (const p of out.operation?.parameters || []) {
        const pSchema = p.schema || p;
        const norm = normalizePropertyEntry(
          {
            name: p.name,
            type: pSchema.type || 'string',
            format: pSchema.format || null,
            maxLength: pSchema.maxLength || null,
            nullable: !p.required,
            required: Boolean(p.required),
            label: p.description ? String(p.description).slice(0, 60) : null
          },
          { isKey: p.in === 'path', requiredOverride: Boolean(p.required) }
        );
        if (p.in === 'path' && norm) keySet.add(norm.name);
        upsertProp(norm);
      }
      for (const schemaVal of Object.values(out.resolvedSchemas || {})) {
        for (const propDef of collectOpenApiSchemaProperties(schemaVal)) {
          upsertProp(normalizePropertyEntry(propDef, { isKey: keySet.has(propDef.name) }));
        }
      }
    }

    if (toolName === 'slice_openapi_schema' && out.found) {
      targetName = out.schemaName || targetName;
      entityType = out.schemaName || entityType;
      for (const propDef of collectOpenApiSchemaProperties(out.schema)) {
        upsertProp(normalizePropertyEntry(propDef));
      }
      for (const refSchema of Object.values(out.resolvedRefs || {})) {
        for (const propDef of collectOpenApiSchemaProperties(refSchema)) {
          upsertProp(normalizePropertyEntry(propDef));
        }
      }
    }
  }

  // Merge CodingSpec entities (includes Help Portal Mandatory/Optional tables & compactSchema strings)
  for (const ent of effectiveCodingSpec.entities || []) {
    if (!entityType && (ent.entityType || ent.entitySet)) {
      targetName = ent.entitySet || ent.entityType || targetName;
      entityType = ent.entityType || ent.entitySet;
    }
    for (const k of ent.keys || []) keySet.add(k);
    for (const cp of ent.properties || []) {
      const parsed = parseCompactPropertySpec(cp);
      if (parsed) upsertProp(normalizePropertyEntry(parsed, { isKey: keySet.has(parsed.name) }));
    }
    for (const mf of ent.mandatoryFields || []) {
      upsertProp(normalizePropertyEntry({ name: mf, type: 'Edm.String', nullable: false }, { isKey: keySet.has(mf), requiredOverride: true }));
    }
    for (const ofield of ent.optionalFields || []) {
      upsertProp(normalizePropertyEntry({ name: ofield, type: 'Edm.String', nullable: true }, { isKey: keySet.has(ofield) }));
    }
  }

  const allEntries = Array.from(propMap.values());
  // Order contracts: keys -> query-matched -> required/Decimal/padded IDs -> remaining (cap to 40 cleanly)
  const prioritized = [
    ...allEntries.filter((e) => e.isKey),
    ...allEntries.filter((e) => !e.isKey && queryMatchedSet.has(e.name)),
    ...allEntries.filter((e) => !e.isKey && !queryMatchedSet.has(e.name) && (e.required || e.numeric_type === 'Decimal' || e.preserve_leading_zeros)),
    ...allEntries.filter((e) => !e.isKey && !queryMatchedSet.has(e.name) && !e.required && e.numeric_type !== 'Decimal' && !e.preserve_leading_zeros)
  ].slice(0, 40);

  const fieldContracts = {};
  const focusFields = [];
  const outputKeyMapPreview = {};

  prioritized.forEach((entry, idx) => {
    fieldContracts[entry.name] = entry;
    outputKeyMapPreview[entry.name] = `k${idx + 1}`;
    if (
      (entry.isKey || entry.required || queryMatchedSet.has(entry.name) || entry.numeric_type === 'Decimal') &&
      focusFields.length < 24
    ) {
      focusFields.push(entry.name);
    }
  });

  if (focusFields.length === 0 && prioritized.length > 0) {
    for (const e of prioritized.slice(0, 8)) focusFields.push(e.name);
  }

  const protocol = String(effectiveCodingSpec.protocol || 'ODATA').toUpperCase();
  const stripOdata = protocol.startsWith('ODATA');
  const completenessStatus = effectiveCodingSpec.completeness?.status === 'complete' ? 'complete' : 'partial';
  const requiresApiHubKey = Boolean(effectiveCodingSpec.completeness?.requiresApiHubKey);
  const keyFields = Array.from(keySet);
  const requiredEvidence = Array.from(
    new Set([...keyFields, ...prioritized.filter((e) => e.required).map((e) => e.name)])
  ).slice(0, 10);
  const decimalFields = prioritized.filter((e) => e.numeric_type === 'Decimal');

  const comments = [
    `# Auto-generated wirepack v0.2.1 contract for ${targetName}${entityType ? ` (${entityType})` : ''}`,
    `# Protocol: ${protocol} | Completeness: ${completenessStatus} | Generated fields: ${prioritized.length}`
  ];
  if (completenessStatus === 'partial') {
    const authHint = requiresApiHubKey
      ? 'SAP_API_HUB_KEY is required to unlock full /$value EDMX/OpenAPI property types.'
      : 'Slice an EDMX entity or OpenAPI endpoint to populate full typed field contracts.';
    comments.push(`# WARNING (Partial Spec): ${authHint}`);
  }

  const fcLines = prioritized.map((entry) => {
    const args = [`kind=${pyStr(entry.kind)}`];
    if (entry.preserve_leading_zeros) args.push('leading_zeros=True');
    if (entry.int64_protected) args.push('int64_protected=True');
    if (entry.max_length) args.push(`fixed_width=${entry.max_length}`);
    if (entry.scale !== null) args.push(`decimal_scale=${entry.scale}`);
    const noteParts = [entry.sapType];
    if (entry.sapLabel) noteParts.push(`SAP label: ${entry.sapLabel}`);
    if (entry.required) noteParts.push('required');
    if (entry.preserve_leading_zeros) noteParts.push('preserve_leading_zeros=True');
    return `    ${pyStr(entry.name)}: FieldContract(${args.join(', ')}),  # ${noteParts.join(' | ')}`;
  });

  const ruleMetadataLines = prioritized.map((entry) => {
    const parts = [
      `"kind": ${pyStr(entry.kind)}`,
      `"preserve_leading_zeros": ${entry.preserve_leading_zeros ? 'True' : 'False'}`,
      `"max_length": ${entry.max_length ?? 'None'}`,
      `"numeric_type": ${entry.numeric_type ? pyStr(entry.numeric_type) : 'None'}`,
      `"scale": ${entry.scale ?? 'None'}`,
      `"required": ${entry.required ? 'True' : 'False'}`,
      `"is_key": ${entry.isKey ? 'True' : 'False'}`
    ];
    if (entry.sapLabel) parts.push(`"sap_label": ${pyStr(entry.sapLabel)}`);
    return `    ${pyStr(entry.name)}: {${parts.join(', ')}},`;
  });

  const numRangeLines = decimalFields.slice(0, 6).map(
    (df) => `        ${pyStr(df.name)}: NumRange(min_val=Decimal("0"), scale=${df.scale ?? 2}),`
  );

  const idFieldArg =
    keyFields.length === 1
      ? pyStr(keyFields[0])
      : keyFields.length > 1
        ? `(${keyFields.map((k) => pyStr(k)).join(', ')})`
        : 'None';

  const pythonLines = [
    ...comments,
    'from decimal import Decimal',
    'from wirepack import DecisionSpec, DisclosurePolicy, FieldContract, NumRange, Run, build_key_map',
    '',
    `TARGET_ENTITY = ${pyStr(targetName)}`,
    `STRIP_ODATA = ${stripOdata ? 'True' : 'False'}  # wirepack strips OData v2/v4 envelopes via strip_wire_clutter()`,
    `FOCUS_FIELDS = ${pyList(focusFields)}`,
    `KEY_FIELDS = ${pyList(keyFields)}`,
    '',
    'FIELD_CONTRACTS: dict[str, FieldContract] = {',
    ...(fcLines.length > 0 ? fcLines : ['    # No typed properties sliced yet']),
    '}',
    '',
    'SAP_CONTRACT_RULES = {',
    ...(ruleMetadataLines.length > 0 ? ruleMetadataLines : []),
    '}',
    '',
    'KEY_MAP = build_key_map(list(FIELD_CONTRACTS.keys()) or FOCUS_FIELDS or ["id"])',
    '',
    'DISCLOSURE_POLICY = DisclosurePolicy(',
    '    deny_paths=("*.password", "*.card_token", "*.Authorization", "*.APIKey"),',
    '    max_probe_fields=8,',
    '    max_probe_bytes=8192,',
    ')',
    '',
    ...(completenessStatus === 'complete'
      ? [
          'DECISION_SPEC = DecisionSpec(',
          '    actions=("APPROVE", "REVIEW", "REJECT"),',
          ...(numRangeLines.length > 0
            ? ['    numbers={', ...numRangeLines, '    },']
            : ['    numbers={},']),
          '    required_evidence=(' +
            (requiredEvidence.length > 0
              ? requiredEvidence.map((r) => pyStr(r)).join(', ') + (requiredEvidence.length === 1 ? ',' : '')
              : '') +
            '),',
          ')'
        ]
      : [
          '# Partial Spec: DecisionSpec scaffold (enable SAP_API_HUB_KEY or slice entity for full required_evidence)',
          'DECISION_SPEC = DecisionSpec(',
          '    actions=("REVIEW", "ESCALATE", "REJECT"),',
          ...(numRangeLines.length > 0
            ? ['    numbers={', ...numRangeLines, '    },']
            : ['    numbers={},']),
          '    required_evidence=(' +
            (requiredEvidence.length > 0
              ? requiredEvidence.map((r) => pyStr(r)).join(', ') + (requiredEvidence.length === 1 ? ',' : '')
              : '') +
            '),',
          ')'
        ]),
    '',
    '',
    'def pack_sap_payload(sap_payload: dict | list) -> dict:',
    '    """Shape & verify a live SAP payload with wirepack before LLM inference."""',
    '    with Run() as run:',
    '        view = run.expose(',
    '            sap_payload,',
    '            intent="decide",',
    '            focus_fields=FOCUS_FIELDS,',
    '            must_see=KEY_FIELDS,',
    '            policy=DISCLOSURE_POLICY,',
    `            id_field=${idFieldArg},`,
    '        )',
    '        shaped = run.shape_input(',
    '            sap_payload,',
    '            focus_fields=FOCUS_FIELDS,',
    '            always_include_keys=KEY_FIELDS,',
    `            id_field=${idFieldArg},`,
    '        )',
    '        return {"vault_view": view, "shaped": shaped, "key_map": KEY_MAP.snapshot(), "report": run.report()}'
  ];

  return {
    targetName,
    entityType,
    protocol,
    stripOdata,
    completeness: completenessStatus,
    requiresApiHubKey,
    fieldCount: prioritized.length,
    keyFields,
    focusFields,
    fieldContracts,
    outputKeyMapPreview,
    decisionSpec: {
      actions: completenessStatus === 'complete' ? ['APPROVE', 'REVIEW', 'REJECT'] : ['REVIEW', 'ESCALATE', 'REJECT'],
      requiredEvidence
    },
    pythonSnippet: pythonLines.join('\n')
  };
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
          description: 'Exact endpoint path from outline_sap_spec (e.g., "/A_BusinessPartner") or plain-English search term.'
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
          description: 'EntityType, EntitySet, ComplexType, Action name, or plain-English/sap:label term (e.g., "buyer", "vendor").'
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
