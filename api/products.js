// api/products.js  — Supabase version (replaces fs-based implementation)
// deploy: 2026-09-22 — bump to trigger clothing-store-api Vercel redeploy
import crypto from 'crypto';
import { supabase } from '../lib/supabase.js';
import { verifyWooWebhookSignature } from '../lib/wooWebhookAuth.js';
import { clearProductsCache } from './webhook.js';
import { fetchProductImageFromPermalink } from '../lib/utils.js';
import { refreshSitemapCategoryUrls, updateCategoryUrlsFromWpTerms } from '../lib/categoryUrls.js';
import { autoUpdateCategoryCollage } from '../lib/collage.js';

const WOOCOMMERCE_WEBHOOK_SECRET = (process.env.WOOCOMMERCE_WEBHOOK_SECRET || '').trim();

console.log('[WooCommerce Product Webhook] WOOCOMMERCE_WEBHOOK_SECRET configured:', !!WOOCOMMERCE_WEBHOOK_SECRET);

// ✅ Get all products
export const getProducts = async (req, res) => {
    try {
        let allData = [];
        let from = 0;
        const batchSize = 1000;
        while (true) {
            const { data, error } = await supabase
                .from('products')
                .select('*')
                .order('created_at', { ascending: true })
                .range(from, from + batchSize - 1);

            if (error) throw error;
            if (!data || data.length === 0) break;
            allData = allData.concat(data);
            if (data.length < batchSize) break;
            from += batchSize;
        }

        // Map snake_case DB columns to the camelCase shape every other consumer of a
        // product object expects (dbRowToProduct is also used by addProduct/updateProduct
        // below, and webhook.js's own getProducts() does the same image_uri -> imageUri
        // mapping for the bot) — this endpoint was the one place still leaking raw rows.
        res.json((allData || []).map(dbRowToProduct));
    } catch (error) {
        console.error('❌ Get Products Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ✅ Add product
export const addProduct = async (req, res) => {
    try {
        const product = req.body;

        console.log('📦 Incoming Product:', product);

        if (!product.name) {
            return res.status(400).json({
                success: false,
                message: 'Product name required'
            });
        }

        // Generate numeric timestamp ID (mirrors the old JSON behaviour)
        const newProduct = {
            id:         Date.now(),
            name:       product.name,
            code:       product.code       || null,
            category:   product.category   || null,
            categories: Array.isArray(product.categories) ? product.categories : (product.category ? [product.category] : []),
            pattern:    product.pattern     || null,
            color:      product.color       || null,
            price:      product.price       !== undefined ? String(product.price) : null,
            stock:      product.stock       !== undefined ? String(product.stock) : '0',
            sizes:      Array.isArray(product.sizes) ? product.sizes : [],
            image_uri:  product.imageUri    || product.image_uri || null,
            permalink:  product.permalink   || null,
            status:     'publish'   // chatbot filters by status='publish' — must set for manually-added products
        };

        const { data, error } = await supabase
            .from('products')
            .insert([newProduct])
            .select()
            .single();

        if (error) throw error;

        console.log('✅ Product Saved');
        clearProductsCache();
        refreshSitemapCategoryUrls().catch(() => {});
        if (newProduct.category) {
            autoUpdateCategoryCollage(newProduct.category, null).catch(() => {});
        }

        // Shape the response to match the original JSON format
        res.json({
            success: true,
            message: 'Product added successfully',
            product: dbRowToProduct(data)
        });
    } catch (error) {
        console.error('❌ Add Product Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ✅ Update product
export const updateProduct = async (req, res) => {
    try {
        const productId = req.params.id;
        const updates   = req.body;

        // Build the update payload mapping camelCase → snake_case
        const dbUpdates = {};
        if (updates.name      !== undefined) dbUpdates.name      = updates.name;
        if (updates.code      !== undefined) dbUpdates.code      = updates.code;
        if (updates.category  !== undefined) dbUpdates.category  = updates.category;
        if (updates.pattern   !== undefined) dbUpdates.pattern   = updates.pattern;
        if (updates.color     !== undefined) dbUpdates.color     = updates.color;
        if (updates.price     !== undefined) dbUpdates.price     = String(updates.price);
        if (updates.stock     !== undefined) dbUpdates.stock     = String(updates.stock);
        if (updates.sizes     !== undefined) dbUpdates.sizes     = Array.isArray(updates.sizes) ? updates.sizes : [];
        if (updates.imageUri  !== undefined) dbUpdates.image_uri = updates.imageUri;
        if (updates.image_uri !== undefined) dbUpdates.image_uri = updates.image_uri;

        const { data, error } = await supabase
            .from('products')
            .update(dbUpdates)
            .eq('id', productId)
            .select()
            .single();

        if (error) {
            if (error.code === 'PGRST116') {   // PostgREST: no rows found
                return res.status(404).json({ success: false, message: 'Product not found' });
            }
            throw error;
        }

        clearProductsCache();
        if (data?.category) {
            autoUpdateCategoryCollage(data.category, null).catch(() => {});
        }

        res.json({
            success: true,
            message: 'Product updated successfully',
            product: dbRowToProduct(data)
        });
    } catch (error) {
        console.error('❌ Update Product Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ✅ Delete product
export const deleteProduct = async (req, res) => {
    try {
        const productId = req.params.id;

        // Check existence first so we can return a proper 404
        const { data: existing, error: fetchError } = await supabase
            .from('products')
            .select('id')
            .eq('id', productId)
            .maybeSingle();

        if (fetchError) throw fetchError;

        if (!existing) {
            return res.status(404).json({ success: false, message: 'Product not found' });
        }

        const { error } = await supabase
            .from('products')
            .delete()
            .eq('id', productId);

        if (error) throw error;
        clearProductsCache();

        res.json({ success: true, message: 'Product deleted successfully' });
    } catch (error) {
        console.error('❌ Delete Product Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ─────────────────────────────────────────────────────────────
// Helper: map DB row → original JSON shape
// ─────────────────────────────────────────────────────────────
function dbRowToProduct(row) {
    return {
        id:         row.id,
        name:       row.name,
        code:       row.code,
        category:   row.category,
        categories: row.categories || [],
        pattern:    row.pattern,
        color:      row.color,
        price:      row.price,
        stock:      row.stock,
        sizes:      row.sizes    || [],
        imageUri:   row.image_uri,
        permalink:  row.permalink || null
    };
}

// Generic umbrella categories ("Men") and marketing tags ("New Arrival") aren't real
// WooCommerce category pages, so skip them when picking the primary category — otherwise a
// product like ["New Arrival", "white shirts"] gets stored with category "New Arrival",
// which has no entry in lib/categoryUrls.js and falls all the way back to the generic shop page.
const GENERIC_CATEGORIES = ['men', 'menu', 'general', 'uncategorized', 'new arrival', 'new arrivals'];

// Returns the most specific WooCommerce category (skips generic umbrella ones like "Men").
const getPrimaryCategory = (categories) => {
    if (!Array.isArray(categories) || categories.length === 0) return 'General';
    const specific = categories.find(c => !GENERIC_CATEGORIES.includes((c.name || '').toLowerCase().trim()));
    return specific ? specific.name.trim() : (categories[0]?.name?.trim() || 'General');
};

// ─────────────────────────────────────────────────────────────
// Shared stock-mapping helper (used by BOTH syncProducts and handleWooWebhook)
//
// Priority rules:
//   1. outofstock / onbackorder  → always 0 (authoritative WooCommerce status)
//   2. instock + manage_stock=true + qty present → use qty (0 or more)
//   3. instock + no qty tracking (manage_stock=false or qty null) → 1 (available, qty unknown)
//   4. anything else → 0
//
// Variable products: the caller should pre-attach _effective_stock_status and
// _effective_stock_quantity (computed from variation-level data) before calling
// this helper. If those fields exist they take priority over the parent fields.
// ─────────────────────────────────────────────────────────────
function mapWooStockToSupabase(p) {
    const stockStatus = p._effective_stock_status ?? p.stock_status;
    const stockQty    = p._effective_stock_quantity !== undefined
                            ? p._effective_stock_quantity
                            : p.stock_quantity;
    const managed     = p.manage_stock;

    let stock;

    if (stockStatus === 'outofstock' || stockStatus === 'onbackorder') {
        stock = '0';
    } else if (stockStatus === 'instock' && managed && stockQty !== null && stockQty !== undefined) {
        stock = String(Math.max(0, Number(stockQty)));
    } else if (stockStatus === 'instock') {
        // No per-item quantity tracking — product is available but quantity unknown
        stock = '1';
    } else {
        stock = '0';
    }

    console.log(
        `[StockMap] id=${p.id} "${(p.name || '').substring(0, 35)}" ` +
        `stock_status=${stockStatus} qty=${stockQty} manage_stock=${managed} type=${p.type ?? '?'} → stock=${stock}`
    );

    return stock;
}

// Fetch WooCommerce credentials from the Supabase settings table so the webhook
// handler can make back-channel API calls for variable-product variation stock.
async function getWooCredentials() {
    const { data, error } = await supabase
        .from('settings')
        .select('key, value')
        .in('key', ['woo_site_url', 'woo_consumer_key', 'woo_consumer_secret']);
    if (error || !data) throw new Error('Failed to read WooCommerce credentials from Supabase');
    const m = Object.fromEntries(data.map(r => [r.key, r.value]));
    return { siteUrl: m.woo_site_url, consumerKey: m.woo_consumer_key, consumerSecret: m.woo_consumer_secret };
}

// For a variable WooCommerce product, fetch all its variations and compute the
// true effective stock (parent product has manage_stock=false + qty=null; the
// per-size stock lives entirely in the child variations).
// Mutates the product object by attaching _effective_stock_quantity and
// _effective_stock_status so that mapWooStockToSupabase() can use them.
async function attachVariationStock(product, { siteUrl, consumerKey, consumerSecret }) {
    try {
        const url = `${siteUrl.replace(/\/$/, '')}/wp-json/wc/v3/products/${product.id}/variations?per_page=100&consumer_key=${encodeURIComponent(consumerKey)}&consumer_secret=${encodeURIComponent(consumerSecret)}`;
        const resp = await fetch(url, { headers: WOO_FETCH_HEADERS });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const text = await resp.text();
        if (isCloudflareChallenge(text)) throw new Error('Cloudflare blocked the variations request');
        const variations = JSON.parse(text);

        let effectiveQty = 0;
        for (const v of variations) {
            if (v.stock_status === 'outofstock' || v.stock_status === 'onbackorder') continue;
            if (v.manage_stock && v.stock_quantity !== null && v.stock_quantity !== undefined) {
                effectiveQty += Math.max(0, Number(v.stock_quantity));
            } else if (v.stock_status === 'instock' && !v.manage_stock) {
                // Untracked variation that is marked instock → count as 1 available unit
                effectiveQty += 1;
            }
        }

        product._effective_stock_quantity = effectiveQty;
        product._effective_stock_status   = effectiveQty > 0 ? 'instock' : 'outofstock';
        console.log(
            `[Variations] id=${product.id} variations=${variations.length} ` +
            `effective_qty=${effectiveQty} → ${product._effective_stock_status}`
        );
    } catch (e) {
        console.warn(`[Variations] Could not fetch variations for product ${product.id}: ${e.message}`);
    }
}

// Headers sent with every WooCommerce API request.
// - Browser-like UA so Cloudflare's basic bot-detection doesn't block us.
// - X-WC-Bypass: a secret token that a Cloudflare WAF "Skip" rule checks —
//   only requests carrying this header+value bypass Cloudflare's security.
//   Set the CF_BYPASS_KEY env var on Vercel and match it in the Cloudflare rule.
// - No Authorization header — Cloudflare WAF specifically flags it from
//   datacenter IPs; WooCommerce HTTPS sites use query-string auth instead.
const CF_BYPASS_KEY = process.env.CF_BYPASS_KEY || '';
const WOO_FETCH_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Connection': 'keep-alive',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'cross-site',
    ...(CF_BYPASS_KEY ? { 'X-WC-Bypass': CF_BYPASS_KEY } : {}),
};

// Detect whether a response body is a Cloudflare challenge page rather than real
// API JSON — the tell-tale is the HTML title "Just a moment" that Cloudflare injects.
function isCloudflareChallenge(text) {
    if (!text) return false;
    // Only check the first 2000 chars to avoid scanning huge JSON payloads
    const head = text.substring(0, 2000);
    return head.includes('Just a moment') || head.includes('cf-browser-verification') || head.includes('cf-challenge-running');
}

// Each dashboard request proxies just one WooCommerce page or variation set. This
// keeps it below the serverless execution limit and avoids browser-originated
// WooCommerce requests being blocked or timing out at the store firewall.
async function fetchWooJson(path, retries = 3) {
    const { siteUrl, consumerKey, consumerSecret } = await getWooCredentials();
    if (!siteUrl || !consumerKey || !consumerSecret) {
        const error = new Error('WooCommerce credentials not configured. Please save them in Settings first.');
        error.statusCode = 400;
        throw error;
    }

    const baseUrl = siteUrl.replace(/\/$/, '');
    // WooCommerce HTTPS sites support query-string auth — this avoids the
    // Authorization header which Cloudflare's WAF blocks from datacenter IPs.
    const url = `${baseUrl}/wp-json/wc/v3/${path}`;
    const separator = url.includes('?') ? '&' : '?';
    const authUrl = `${url}${separator}consumer_key=${encodeURIComponent(consumerKey)}&consumer_secret=${encodeURIComponent(consumerSecret)}`;

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
        // Back off between retries (0 ms → 2 s → 4 s → 6 s)
        if (attempt > 0) {
            await new Promise(r => setTimeout(r, attempt * 2000));
            console.log(`[Woo proxy] Retry ${attempt}/${retries} for ${path}`);
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 9000);
        try {
            const response = await fetch(authUrl, {
                headers: WOO_FETCH_HEADERS,
                signal: controller.signal
            });

            const text = await response.text();

            // Cloudflare challenge detected — retry instead of failing immediately
            if (isCloudflareChallenge(text)) {
                lastError = new Error(
                    'Your WooCommerce site is behind Cloudflare protection and is blocking API requests. ' +
                    'Please disable "Bot Fight Mode" in Cloudflare (Security → Bots) or add a WAF exception for /wp-json/* path.'
                );
                lastError.statusCode = 403;
                console.warn(`[Woo proxy] Cloudflare challenge on attempt ${attempt + 1} for ${path} (status=${response.status})`);
                continue;
            }

            if (!response.ok) {
                const snippet = text.substring(0, 200);
                lastError = new Error(`WooCommerce API error ${response.status}: ${snippet}`);
                lastError.statusCode = response.status;
                // 5xx errors are worth retrying; 4xx errors are not
                if (response.status >= 500) continue;
                throw lastError;
            }

            // Parse the JSON from the already-read text body
            try {
                return JSON.parse(text);
            } catch (parseErr) {
                lastError = new Error('WooCommerce returned invalid JSON. The response may have been intercepted by a firewall or caching plugin.');
                lastError.statusCode = 502;
                continue;
            }
        } catch (error) {
            if (error.name === 'AbortError') {
                lastError = new Error('WooCommerce did not respond within 9 seconds. Please try the sync again.');
                lastError.statusCode = 504;
                continue;
            }
            lastError = error;
            // Network errors are worth retrying
            if (error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT' || error.code === 'ECONNREFUSED') continue;
            throw error;
        } finally {
            clearTimeout(timeout);
        }
    }

    throw lastError;
}

export const getWooProductsPage = async (req, res) => {
    const page = Number.parseInt(req.query.page, 10);
    if (!Number.isInteger(page) || page < 1 || page > 1000) {
        return res.status(400).json({ success: false, message: 'A valid product page is required.' });
    }
    try {
        const products = await fetchWooJson(`products?status=publish&per_page=100&page=${page}`);
        res.json({ success: true, products: Array.isArray(products) ? products : [] });
    } catch (error) {
        console.error('[Woo proxy] Product page failed:', error.message);
        res.status(error.statusCode || 502).json({ success: false, message: error.message });
    }
};

export const getWooProductVariations = async (req, res) => {
    const productId = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(productId) || productId < 1) {
        return res.status(400).json({ success: false, message: 'A valid product id is required.' });
    }
    try {
        const variations = await fetchWooJson(`products/${productId}/variations?per_page=100`);
        res.json({ success: true, variations: Array.isArray(variations) ? variations : [] });
    } catch (error) {
        console.error(`[Woo proxy] Variations for ${productId} failed:`, error.message);
        res.status(error.statusCode || 502).json({ success: false, message: error.message });
    }
};

// Helper: map a single WooCommerce product payload → database row schema.
// Stock is computed by mapWooStockToSupabase (shared with syncProducts).
const mapWooProductToDb = (p) => {
    const sizeAttr = p.attributes?.find(a => a.name?.toLowerCase() === 'size');
    const sizes = sizeAttr ? (Array.isArray(sizeAttr.options) ? sizeAttr.options : []) : [];

    const colorAttr = p.attributes?.find(a => a.name?.toLowerCase() === 'color');
    const color = colorAttr ? (Array.isArray(colorAttr.options) ? colorAttr.options[0] : colorAttr.options) : null;

    return {
        id:          p.id,
        name:        p.name,
        code:        p.sku || String(p.id),
        category:    getPrimaryCategory(p.categories),
        categories:  (p.categories || []).map(c => (c.name || '').trim()).filter(Boolean),
        pattern:     p.pattern || null,
        color:       color || p.color || null,
        price:       p.price !== undefined ? String(p.price) : '0',
        stock:       mapWooStockToSupabase(p),
        sizes:       sizes,
        image_uri:   (() => {
            const explicitMirror = p.image_uri || p.imageUri || '';
            if (typeof explicitMirror === 'string' && explicitMirror.includes('/product-images/')) {
                return explicitMirror;
            }
            let src = p.images?.[0]?.src || p.images?.[0]?.url || p.images?.[0]?.guid || explicitMirror || null;
            if (!src && Array.isArray(p.images) && p.images.length > 0) {
                src = typeof p.images[0] === 'string' ? p.images[0] : (p.images[0]?.src || null);
            }
            if (!src) return null;
            if (src.includes('supercollections.in') && !src.includes('www.supercollections.in')) {
                return src.replace('://supercollections.in', '://www.supercollections.in');
            }
            return src;
        })(),
        permalink:   p.permalink || null,
        status:      p.status || 'publish'
    };
};

// ✅ Batch Sync products from WooCommerce — also the self-healing reconciliation point (no
// Vercel Cron on the Hobby plan: 10s function timeout and once-a-day-only cron schedules rule
// out a background job for a ~214-product catalog). The dashboard's "Refresh" button already
// does the slow part (fetching every published product + per-variation stock) in the OWNER'S
// BROWSER via getWooProducts() — that has no Vercel timeout at all, since it never touches a
// Vercel function until it POSTs the finished array here. This endpoint only does one bulk
// upsert plus one delete query, so it stays fast regardless of catalog size.
export const syncProducts = async (req, res) => {
    try {
        const { products } = req.body;

        if (!Array.isArray(products)) {
            return res.status(400).json({
                success: false,
                message: 'Products array required'
            });
        }

        // Safety guard — an empty payload (WooCommerce credentials expired, site unreachable
        // mid-fetch, etc.) must never be treated as "the store now has 0 products" and wipe
        // everything in the reconciliation step below. Bail out before touching Supabase at all.
        if (products.length === 0) {
            console.warn('[SyncProducts] Received an empty products array — skipping sync entirely (no upsert, no delete) to protect existing data.');
            return res.status(400).json({
                success: false,
                message: 'Received 0 products from WooCommerce — sync skipped to protect existing data. Check the WooCommerce connection and try again.'
            });
        }

        console.log(`🔄 Syncing ${products.length} products from WooCommerce...`);

        // mapWooProductToDb calls mapWooStockToSupabase which logs every product's
        // stock_status / qty / computed result — visible in Vercel logs.
        const dbProducts = products.map(p => mapWooProductToDb(p));

        // Chunked batch upsert without .select() so large catalogs finish well within Vercel's 10s limit
        for (let i = 0; i < dbProducts.length; i += 250) {
            const batch = dbProducts.slice(i, i + 250);
            const { error } = await supabase
                .from('products')
                .upsert(batch, { onConflict: 'id' });
            if (error) throw error;
        }

        // ─── Reconciliation: remove anything no longer live ───
        // getWooProducts() (dashboard-web/src/api/productsApi.js) fetches the FULL published
        // catalog with status=publish before calling this endpoint, so `products` here IS the
        // complete live catalog, not a partial slice — any Supabase row whose id isn't in it has
        // been deleted, trashed, or unpublished in WooCommerce since the last sync. This is
        // exactly how a handful of dead "white shirt" listings lingered in Supabase and kept
        // getting recommended by the bot with 404 links — syncProducts previously only ever
        // upserted, never removed anything.
        //
        // Guarded the same way the webhook's own status check is guarded: skip the delete if
        // more than half of today's known catalog would vanish — that smells like a bad/partial
        // fetch rather than the catalog actually shrinking that much. The upsert above still ran,
        // so nothing is lost by waiting for the owner's next Refresh click to retry the delete.
        let existingRows = [];
        let from = 0;
        while (true) {
            const { data, error: existingError } = await supabase
                .from('products')
                .select('id')
                .range(from, from + 999);
            if (existingError) throw existingError;
            if (!data || data.length === 0) break;
            existingRows = existingRows.concat(data);
            if (data.length < 1000) break;
            from += 1000;
        }

        const knownIds = existingRows || [];
        const liveIds = new Set(dbProducts.map(p => p.id));
        const staleIds = knownIds.map(r => r.id).filter(id => !liveIds.has(id));
        const staleRatio = knownIds.length > 0 ? staleIds.length / knownIds.length : 0;

        const reconcileFull = req.body?.reconcileFull === true && dbProducts.length >= 100;
        let deletedCount = 0;
        if (staleIds.length > 0 && (staleRatio <= 0.5 || reconcileFull)) {
            for (let i = 0; i < staleIds.length; i += 200) {
                const batch = staleIds.slice(i, i + 200);
                const { error: deleteError } = await supabase.from('products').delete().in('id', batch);
                if (deleteError) throw deleteError;
            }
            deletedCount = staleIds.length;
            console.log(`🗑️ [SyncProducts] Removed ${deletedCount} product(s) no longer published in WooCommerce.`);
        } else if (staleIds.length > 0) {
            console.warn(`[SyncProducts] ${staleIds.length}/${knownIds.length} Supabase products (${Math.round(staleRatio * 100)}%) are missing from this sync's fetch — skipping delete as a safety guard.`);
        }

        console.log(`✅ Successfully synced ${dbProducts.length} products to database! (${deletedCount} removed)`);
        clearProductsCache();

        if (Array.isArray(req.body.wpCategories) && req.body.wpCategories.length > 0) {
            await updateCategoryUrlsFromWpTerms(req.body.wpCategories).catch(() => {});
        } else {
            refreshSitemapCategoryUrls().catch(() => {});
        }
        const uniqueCategories = [...new Set(dbProducts.map(p => p.category).filter(Boolean))];
        Promise.allSettled(uniqueCategories.slice(0, 15).map(cat => autoUpdateCategoryCollage(cat, dbProducts))).catch(() => {});

        res.json({
            success: true,
            message: `Successfully synced ${dbProducts.length} products to database! Removed ${deletedCount} no-longer-published product(s).`,
            count: dbProducts.length,
            deleted: deletedCount
        });
    } catch (error) {
        console.error('❌ Sync Products Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ✅ Server-side WooCommerce Sync — fetches products FROM WooCommerce on the server
// (avoids browser CORS/firewall blocks when Dashboard calls WooCommerce directly)
export const syncFromWoo = async (req, res) => {
    try {
        const { siteUrl, consumerKey, consumerSecret } = await getWooCredentials();

        if (!siteUrl || !consumerKey || !consumerSecret) {
            return res.status(400).json({
                success: false,
                message: 'WooCommerce credentials not configured. Please save them in Settings first.'
            });
        }

        const headers = WOO_FETCH_HEADERS;
        const baseUrl = `${siteUrl.replace(/\/$/, '')}/wp-json/wc/v3/products`;

        // Fetch all published products with pagination
        let allProducts = [];
        let page = 1;
        let hasMore = true;

        while (hasMore) {
            const url = `${baseUrl}?status=publish&per_page=100&page=${page}&consumer_key=${encodeURIComponent(consumerKey)}&consumer_secret=${encodeURIComponent(consumerSecret)}`;
            console.log(`[SyncFromWoo] Fetching page ${page}...`);
            const resp = await fetch(url, { headers });
            const respText = await resp.text();
            if (isCloudflareChallenge(respText)) {
                throw new Error('Your WooCommerce site is behind Cloudflare protection. Please whitelist your server IP or disable "Under Attack" mode for the /wp-json/* path.');
            }
            if (!resp.ok) {
                throw new Error(`WooCommerce API error ${resp.status}: ${respText.substring(0, 200)}`);
            }
            const products = JSON.parse(respText);
            if (Array.isArray(products) && products.length > 0) {
                allProducts = [...allProducts, ...products];
                if (products.length < 100) hasMore = false;
                else page++;
            } else {
                hasMore = false;
            }
        }

        console.log(`[SyncFromWoo] Fetched ${allProducts.length} products from WooCommerce`);

        if (allProducts.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'WooCommerce returned 0 products. Check your store URL and credentials.'
            });
        }

        // Attach variation stock for variable products
        const variableProducts = allProducts.filter(p => p.type === 'variable');
        if (variableProducts.length > 0) {
            const creds = { siteUrl, consumerKey, consumerSecret };
            await Promise.all(variableProducts.map(p => attachVariationStock(p, creds)));
        }

        const dbProducts = allProducts.map(p => mapWooProductToDb(p));

        // Upsert all to Supabase
        const { data, error } = await supabase
            .from('products')
            .upsert(dbProducts, { onConflict: 'id' })
            .select();

        if (error) throw error;

        // Reconciliation: remove stale products
        let existingRows = [];
        let from = 0;
        while (true) {
            const { data, error: existingError } = await supabase
                .from('products')
                .select('id')
                .range(from, from + 999);
            if (existingError) throw existingError;
            if (!data || data.length === 0) break;
            existingRows = existingRows.concat(data);
            if (data.length < 1000) break;
            from += 1000;
        }

        const liveIds = new Set(dbProducts.map(p => p.id));
        const staleIds = (existingRows || []).map(r => r.id).filter(id => !liveIds.has(id));
        const staleRatio = existingRows?.length > 0 ? staleIds.length / existingRows.length : 0;

        let deletedCount = 0;
        if (staleIds.length > 0 && staleRatio <= 0.5) {
            for (let i = 0; i < staleIds.length; i += 50) {
                const batch = staleIds.slice(i, i + 50);
                const { error: deleteError } = await supabase.from('products').delete().in('id', batch);
                if (deleteError) throw deleteError;
            }
            deletedCount = staleIds.length;
        }

        clearProductsCache();
        console.log(`✅ [SyncFromWoo] Synced ${dbProducts.length} products, removed ${deletedCount}`);

        res.json({
            success: true,
            message: `Successfully synced ${dbProducts.length} products from WooCommerce! Removed ${deletedCount} outdated product(s).`,
            count: dbProducts.length,
            deleted: deletedCount
        });
    } catch (error) {
        console.error('❌ SyncFromWoo Error:', error.message);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ✅ WooCommerce Webhook Handler (Automatic Live Sync)
export const handleWooWebhook = async (req, res) => {
    const topic = req.headers['x-wc-webhook-topic'] || '';
    const signature = req.headers['x-wc-webhook-signature'] || '';
    const rawBody = req.rawBody || '';
    const payload = req.body || {};

    console.log(`🔌 [WooCommerce Webhook] Topic: "${topic}", HasSignature: ${!!signature}, PayloadKeys: ${Object.keys(payload).join(',')}`);

    // 1. Initial WooCommerce verification test / ping
    // Sent when creating or saving a webhook in WooCommerce admin (WooCommerce > Settings > Advanced > Webhooks).
    // WooCommerce sends a test request to verify the delivery URL (topic is often empty or 'action.woocommerce_webhook_should_deliver'
    // or contains 'ping'/'webhook.test', and payload contains { webhook_id: <id> } or lacks product fields).
    // Acknowledge with 200 immediately so WooCommerce successfully saves and activates the webhook!
    const isPing = !topic ||
                   topic.includes('webhook.test') ||
                   topic.includes('should_deliver') ||
                   topic.includes('ping') ||
                   payload.webhook_id !== undefined ||
                   (!payload.id && !payload.name);

    if (isPing) {
        console.log('✅ [WooCommerce Webhook] Verification ping detected — acknowledging 200 OK');
        return res.status(200).json({ success: true, message: 'Webhook registered successfully!' });
    }

    // 2. Real product events (product.created, product.updated, product.deleted):
    // Perform HMAC signature check against WOOCOMMERCE_WEBHOOK_SECRET
    if (WOOCOMMERCE_WEBHOOK_SECRET) {
        if (!signature) {
            console.error('[WooCommerce Webhook] ❌ Missing x-wc-webhook-signature header on event — rejecting');
            return res.status(400).send('Missing signature');
        }

        if (!verifyWooWebhookSignature(rawBody, signature, WOOCOMMERCE_WEBHOOK_SECRET)) {
            console.error('[WooCommerce Webhook] ❌ Signature mismatch — rejecting (possible spoofed request)');
            return res.status(400).send('Invalid signature');
        }
        console.log('[WooCommerce Webhook] ✅ Signature verified');
    } else {
        console.warn('[WooCommerce Webhook] ⚠️ WOOCOMMERCE_WEBHOOK_SECRET not configured — signature verification bypassed');
    }

    try {
        if (topic === 'product.created' || topic === 'product.updated') {
            if (!payload || !payload.id) {
                return res.status(400).json({ success: false, message: 'Invalid payload' });
            }

            // A status transition (trash/draft/pending/private) arrives as 'product.updated', not
            // 'product.deleted' — WooCommerce only fires product.deleted on a genuine permanent
            // delete. Previously this branch upserted the payload regardless of status, so
            // un-publishing a product (without permanently deleting it) left it fully visible to
            // the bot forever. Remove it from Supabase the moment it's no longer 'publish' instead.
            if (payload.status && payload.status !== 'publish') {
                const { error } = await supabase.from('products').delete().eq('id', payload.id);
                if (error) throw error;
                console.log(`🗑️ [WooCommerce Webhook] Product ${payload.id} (${payload.name}) status="${payload.status}" — removed from Supabase.`);
                clearProductsCache();
                return res.json({ success: true });
            }

            // If a single variation changed, update its parent product's stock rather than
            // inserting the variation as a top-level product in the catalog.
            if (payload.type === 'variation') {
                console.log(`[WooCommerce Webhook] Variation ${payload.id} received (parent ${payload.parent_id}) — refreshing parent variation stock.`);
                if (payload.parent_id) {
                    try {
                        const creds = await getWooCredentials();
                        const parentUrl = `${creds.siteUrl.replace(/\/$/, '')}/wp-json/wc/v3/products/${payload.parent_id}?consumer_key=${encodeURIComponent(creds.consumerKey)}&consumer_secret=${encodeURIComponent(creds.consumerSecret)}`;
                        const resp = await fetch(parentUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
                        if (resp.ok) {
                            const parent = await resp.json();
                            await attachVariationStock(parent, creds);
                            const dbProduct = mapWooProductToDb(parent);
                            await supabase.from('products').upsert([dbProduct], { onConflict: 'id' });
                            clearProductsCache();
                        }
                    } catch (e) {
                        console.warn(`[WooWebhook] Failed to refresh parent ${payload.parent_id} on variation update:`, e.message);
                    }
                }
                return res.json({ success: true });
            }

            // Variable products carry stock at the variation level (parent has manage_stock=false,
            // stock_quantity=null). Fetch variation stock via back-channel API call so
            // mapWooStockToSupabase() gets accurate _effective_stock_* fields.
            if (payload.type === 'variable') {
                try {
                    const creds = await getWooCredentials();
                    await attachVariationStock(payload, creds);
                } catch (e) {
                    console.warn(`[WooWebhook] Could not enrich variation stock for product ${payload.id}: ${e.message} — falling back to parent stock_status`);
                }
            }

            const dbProduct = mapWooProductToDb(payload);
            if (!dbProduct.image_uri && dbProduct.permalink) {
                try {
                    const liveImg = await fetchProductImageFromPermalink(dbProduct.permalink);
                    if (liveImg) dbProduct.image_uri = liveImg;
                } catch (imgErr) {
                    console.warn(`[WooWebhook] Could not fetch live image from permalink for product ${payload.id}:`, imgErr.message);
                }
            }
            console.log('[WooWebhook] Mapped row about to be upserted:', JSON.stringify(dbProduct));
            const { error } = await supabase
                .from('products')
                .upsert([dbProduct], { onConflict: 'id' });

            if (error) throw error;
            console.log(`✅ [WooCommerce Webhook] Product ${payload.id} (${payload.name}) synced successfully.`);

            // Refresh live category URLs & automatically update category collage in background
            refreshSitemapCategoryUrls().catch(() => {});
            if (dbProduct.category) {
                autoUpdateCategoryCollage(dbProduct.category, null).catch(() => {});
            }
        }
        
        else if (topic === 'product.deleted') {
            if (!payload || !payload.id) {
                return res.status(400).json({ success: false, message: 'Invalid payload' });
            }

            const { error } = await supabase
                .from('products')
                .delete()
                .eq('id', payload.id);

            if (error) throw error;
            console.log(`🗑️ [WooCommerce Webhook] Product ${payload.id} deleted successfully.`);
        }

        clearProductsCache();
        res.json({ success: true });
    } catch (error) {
        console.error('❌ WooCommerce Webhook Error:', error.message);
        res.status(500).json({ success: false, message: error.message });
    }
};

function hashImageSrc(src) {
    return crypto.createHash('md5').update(String(src || '')).digest('hex').slice(0, 10);
}

// POST /api/products/mirror-check
// Checks which WooCommerce product images already have a current mirror in Supabase Storage
// so browser sync only uploads new or changed thumbnails.
export const checkMirroredProductImages = async (req, res) => {
    try {
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        if (items.length === 0) {
            return res.json({ success: true, mirrored: {}, needUpload: [] });
        }

        const existingMap = new Map();
        let from = 0;
        while (true) {
            const { data, error } = await supabase
                .from('products')
                .select('id, image_uri')
                .range(from, from + 999);
            if (error) throw error;
            if (!data || data.length === 0) break;
            for (const row of data) existingMap.set(Number(row.id), row.image_uri || '');
            if (data.length < 1000) break;
            from += 1000;
        }

        // Also index files already present in the 'product-images' storage bucket so partial
        // or previous runs reuse uploaded thumbnails without re-uploading from Chrome.
        const bucketFiles = new Set();
        let offset = 0;
        while (true) {
            const { data: bList, error: bErr } = await supabase.storage
                .from('product-images')
                .list('', { limit: 1000, offset });
            if (bErr || !bList || bList.length === 0) break;
            for (const f of bList) bucketFiles.add(f.name);
            if (bList.length < 1000) break;
            offset += 1000;
        }

        const mirrored = {};
        const needUpload = [];
        for (const item of items) {
            const id = Number(item?.id);
            const src = item?.src || '';
            if (!id || !src) continue;
            const hash = hashImageSrc(src);
            const filename = `p_${id}_${hash}.jpg`;
            const expectedSuffix = `/product-images/${filename}`;
            const currentUri = existingMap.get(id) || '';
            if (currentUri.includes(expectedSuffix)) {
                mirrored[id] = currentUri;
            } else if (bucketFiles.has(filename)) {
                const { data: pub } = supabase.storage.from('product-images').getPublicUrl(filename);
                if (pub?.publicUrl) mirrored[id] = pub.publicUrl;
                else needUpload.push({ id, src, hash });
            } else {
                needUpload.push({ id, src, hash });
            }
        }

        return res.json({ success: true, mirrored, needUpload });
    } catch (err) {
        console.error('❌ mirror-check error:', err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// POST /api/products/mirror-upload
// Receives resized JPEG dataUrls from the owner's logged-in browser and stores them in
// public Supabase Storage ('product-images') so bot/collage fetches never hit Cloudflare 403.
export const uploadMirroredProductImages = async (req, res) => {
    try {
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        if (items.length === 0) {
            return res.json({ success: true, urls: {} });
        }

        try {
            const { data: buckets } = await supabase.storage.listBuckets();
            if (!buckets || !buckets.some(b => b.name === 'product-images')) {
                await supabase.storage.createBucket('product-images', {
                    public: true,
                    allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp']
                });
            }
        } catch (bucketErr) {
            console.warn('[ProductImages] Bucket check skipped:', bucketErr.message);
        }

        const urls = {};
        for (const item of items) {
            const id = Number(item?.id);
            const hash = String(item?.hash || '').replace(/[^a-f0-9]/gi, '').slice(0, 10);
            const dataUrl = String(item?.dataUrl || '');
            const b64Match = dataUrl.match(/^data:image\/[a-z+]+;base64,(.+)$/i);
            if (!id || !hash || !b64Match) continue;

            const buf = Buffer.from(b64Match[1], 'base64');
            const filename = `p_${id}_${hash}.jpg`;
            const { error: upErr } = await supabase.storage
                .from('product-images')
                .upload(filename, buf, {
                    contentType: 'image/jpeg',
                    cacheControl: '31536000',
                    upsert: true
                });
            if (upErr) {
                console.warn(`[ProductImages] Upload failed for ${filename}:`, upErr.message);
                continue;
            }
            const { data: pub } = supabase.storage.from('product-images').getPublicUrl(filename);
            if (pub?.publicUrl) urls[id] = pub.publicUrl;
        }

        return res.json({ success: true, urls });
    } catch (err) {
        console.error('❌ mirror-upload error:', err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};
