// api/webhook.js  — Supabase version (replaces fs-based implementation)
import axios from 'axios';
import dotenv from 'dotenv';
import crypto from 'crypto';
import { supabase } from '../lib/supabase.js';
import { createProductCollage, createRecommendationCollage, createPromoCollage } from '../lib/collage.js';
import { getCategoryUrl } from '../lib/categoryUrls.js';
import { detectNewFaqIntent } from '../lib/intents.js';
import { addWhatsAppUTM, SIZE_QTY_STRUCTURED_STATES, ORDER_GUIDE_VIDEO_URL, GUIDED_FALLBACK_REPLY, buildGuidedFallbackReply, fetchProductImageFromPermalink } from '../lib/utils.js';

dotenv.config();

const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_ID || process.env.PHONE_NUMBER_ID;

// ✅ Startup diagnostic — visible in Vercel logs immediately on cold start
console.log('[STARTUP] ENV CHECK:');
console.log('  WHATSAPP_TOKEN exists:', !!WHATSAPP_TOKEN);
console.log('  PHONE_NUMBER_ID exists:', !!PHONE_NUMBER_ID);
console.log('  VERIFY_TOKEN exists:', !!VERIFY_TOKEN);
console.log('  SUPABASE_URL exists:', !!process.env.SUPABASE_URL);

const processed = new Set();
export const userSessions = {}; // In-memory per-user conversation state

// =============================
// Database Helpers  (all async — Supabase)
// =============================

export async function getWelcomeMessagePrefix() {
    try {
        const { data, error } = await supabase
            .from('settings')
            .select('value')
            .eq('key', 'welcome_message')
            .single();
        if (data && data.value && data.value.trim()) {
            return data.value.trim() + "\n\n";
        }
    } catch (err) {
        console.error("Failed to load welcome message from database:", err);
    }
    return "";
}

// Second message sent right after the welcome/menu greeting, only when a coupon is
// currently active — mirrors the store_settings lookup in lib/intents.js's
// matchCouponCode, but returns null (stay silent) instead of a "no offer" reply when
// coupon_enabled is false, since this is an unprompted greeting add-on, not an answer to
// a customer's direct question about coupons.
async function getActiveCouponWelcomeReply() {
    try {
        const { data, error } = await supabase
            .from('store_settings')
            .select('coupon_code, coupon_enabled')
            .eq('id', 1)
            .single();

        if (error || !data || !data.coupon_enabled || !data.coupon_code) return null;

        return `🎉 *Today's Special Offer!*\nUse coupon code *${data.coupon_code}* at checkout\nfor FREE Shipping! 🚚`;
    } catch (err) {
        console.error('[Greeting] getActiveCouponWelcomeReply: unexpected error', err);
        return null;
    }
}

const ORDER_GUIDANCE_VIDEO_ENABLED = false;

// Top-level welcome menu shown on every greeting — 6 product categories + 3 utility options.
// Numbers 1-6 map 1:1 with CATEGORY_LINKS below; 7/8 route to the existing ORDER_HELP /
// CUSTOMER_SUPPORT intents (see handleIntent's MAIN_MENU_SELECT case) instead of new logic.
const MAIN_MENU_TEXT = `👋 Welcome to Super Collection!
We offer premium shirts, t-shirts, pants & more! 🛍️

Please reply with a number:

1️⃣ Shirts
2️⃣ T-Shirts
3️⃣ Pants
4️⃣ Track Pants
5️⃣ Imported Shorts
6️⃣ New Arrivals

7️⃣ Order Status
8️⃣ Talk to Support
9️⃣ Size Guide`;

// Sent when the customer replies "9" (9️⃣ Size Guide) to the main menu.
const SIZE_GUIDE_TEXT = `📏 Size Guide (in inches)

\`\`\`
Size  Chest  Length
S     38     28
M     40     29
L     42     30
XL    44     31
XXL   46     32
\`\`\`

💡 Tip: Chest measure panna armpit kulla irundhu round ah measure pannunga.
If in-between sizes la irundha, next size eduthukonga.`;

// Verified against the live https://www.supercollections.in/product_cat-sitemap.xml — note the
// T-Shirts parent category's real slug is "t-shirts-2" (not "t-shirts"), a pre-existing slug
// collision on the WooCommerce site, not a typo here.
const CATEGORY_LINKS = {
    "1": { name: "Shirts", label: "shirts", emoji: "👔", url: addWhatsAppUTM("https://www.supercollections.in/product-category/shirts/") },
    "2": { name: "T-Shirts", label: "t-shirts", emoji: "👕", url: addWhatsAppUTM("https://www.supercollections.in/product-category/t-shirts-2/") },
    "3": { name: "Pants", label: "pants", emoji: "👖", url: addWhatsAppUTM("https://www.supercollections.in/product-category/pants/") },
    "4": { name: "Track Pants", label: "track pants", emoji: "🏃", url: addWhatsAppUTM("https://www.supercollections.in/product-category/track-pants/") },
    "5": { name: "Imported Shorts", label: "imported shorts", emoji: "🩳", url: addWhatsAppUTM("https://www.supercollections.in/product-category/imported-shorts/") },
    "6": { name: "New Arrivals", label: "new arrivals", emoji: "✨", url: addWhatsAppUTM("https://www.supercollections.in/product-category/new-arrivals/") }
};
// Simplified 7-item "pick a category" quick menu shown by goToTopCategoryMenu() — replaces the
// old flat list of every WooCommerce subcategory across all parents at once. Mirrors MAIN_MENU_TEXT's
// category set (1-6 + New Arrivals) but adds "Men" as a catch-all 6th slot, since this menu (unlike
// the main welcome menu) has no separate utility options competing for numbers. The index in this
// array (0-based) + 1 must stay in sync with the numbers in TOP_CATEGORY_MENU_TEXT below.
const TOP_CATEGORY_MENU_NAMES = ['Shirts', 'T-Shirts', 'Pants', 'Track Pants', 'Imported Shorts', 'Men', 'New Arrivals'];
const TOP_CATEGORY_MENU_TEXT = `*Select a Category* 📋

1️⃣ Shirts
2️⃣ T-Shirts
3️⃣ Pants
4️⃣ Track Pants
5️⃣ Imported Shorts
6️⃣ Men
7️⃣ New Arrivals`;

const CUSTOMER_SUPPORT_MESSAGE = "Customer Support\n+91 8668066503\n+91 7418755096";
const DELIVERY_CHARGE_SUPPORT_REPLY = `🙏 Sorry about that. For delivery charge-related concerns, please contact our team and we'll help you further:\n📞 +91 8668066503\n📞 +91 7418755096`;
const ORDER_GUIDANCE_VIDEO_FALLBACK = "Order Guidance Video\nhttps://drive.google.com/file/d/1wXwDqhYUpB_uv6v38kl9Gdh6mX2fTykG/view?usp=drivesdk";

function isDeliveryChargeComplaint(text = '') {
    const normalized = String(text || '').toLowerCase();
    const deliveryChargeTerms = [
        'delivery fee', 'delivery charge', 'delivery charges',
        'shipping fee', 'shipping charge', 'shipping charges',
        'shipping cost', 'courier fee', 'courier charge'
    ];
    const complaintSignals = [
        'too high', 'very high', 'so high', 'high bro', 'too much',
        'costly', 'expensive', 'not fair', 'unfair', 'wrong',
        'problem', 'issue', 'error', 'bug', 'extra charge',
        'extra fee', 'overcharged', 'over charged', 'romba jasthi',
        'romba jaasthi', 'jasthi', 'jaasthi', 'adhigam'
    ];

    return deliveryChargeTerms.some(term => normalized.includes(term)) &&
        complaintSignals.some(signal => normalized.includes(signal));
}

// ─── New intent reply constants (see detectIntent: Intent 1 = size/qty availability,
// Intent 2 = COD/payment method, Intent 3 = general collection request) ───
// Bare shop-page link, UTM-tagged once here and reused by every reply that points there.
const SHOP_URL = addWhatsAppUTM('https://supercollections.in/shop/');

const SIZE_QTY_AVAILABLE_REPLY = `✅ Yes, available!\n\n👇 எல்லா sizes & colours பாக்க, order போட இந்த link click பண்ணுங்க:\n${SHOP_URL}`;
const COD_NOT_AVAILABLE_REPLY = `😊 Sorry, Cash on Delivery is not available currently.\n\nWe accept secure online payments only. Just place your order on our website & pay easily 👇\n${SHOP_URL}`;
const ONLINE_PAYMENT_INFO_REPLY = `💳 We accept secure online payments!\n\nJust place your order on our website and pay easily via UPI/cards 👇\n${SHOP_URL}`;
const HOW_TO_ORDER_REPLY = `🛍️ Ordering is super easy!\n\n1️⃣ Type *menu* to browse, or tell me what you want (e.g. "plain shirt")\n2️⃣ Tap the website link we send you\n3️⃣ On the website: choose size & colour, add to cart\n4️⃣ Checkout & pay securely online ✅\n\nIt takes just 2 minutes! 😊\n\nNeed help? Contact our team:\n📞 +91 8668066503`;
const SHOP_ADDRESS_REPLY = `📍 *Super Collections*\n127/100, Srinivasa Street\nUdumalpet – 642126, Tamil Nadu\n\nVisit pannanuma illa direction venuma? Engateam ah contact pannunga:\n📞 +91 8668066503\n\nOnline la order panna *menu* type pannunga! 😊`;
const STOCK_OUT_COMPLAINT_REPLY = `😔 Sorry for the trouble! Stock vanthathum udane update panrom. 🙏\n\nPlease konja naal kazhichu check pannunga, illa engateam ah contact pannunga:\n📞 +91 8668066503`;
const GENERAL_COLLECTION_REPLY = `🛍️ Yes, we have lots of collections!\n\nPlease visit our website to explore everything 👇\n${SHOP_URL}`;

// Distinctive multi-letter size tokens (XL, XXL, 2XL, 3XL, XS) are safe to match anywhere in the
// message. Single-letter S/M/L are only counted when paired with the word "size" (either order)
// or when they're the entire message on their own, since a stray "s"/"m"/"l" inside an ordinary
// sentence is too easy to misread as a size. Quantity phrasing ("4 pieces", "2 tshirts", "I want
// 4 pieces") and waist/length measurement phrasing ("38 lenth 46") round out the rest of the "do
// you have this size/qty" pattern. Callers must only use this once a parent-category word has
// already been ruled out, so a real product query like "plain shirt cream" never reaches it.
const SIZE_NUMERIC_PATTERN = /\bsize\s*[:\-]?\s*(\d{2,3})\b|\b(\d{2,3})\s*size\b/i;
const SIZE_LETTER_TOKEN_PATTERN = /\b(xxxl|xxl|3xl|2xl|xl|xs)\b/i;
const SIZE_SML_WITH_WORD_PATTERN = /\bsize\s*[:\-]?\s*(s|m|l)\b|\b(s|m|l)\s*size\b/i;
const MEASUREMENT_PATTERN = /\b(lenth|length|waist|chest)\b/i;
const QTY_UNIT_PATTERN = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s*(pieces?|pcs?|nos?|qty|quantity|t-?shirts?|tshirts?|shirts?|pants?)\b/i;
const QTY_WANT_PATTERN = /\b(i\s*want|need|require)\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/i;

function isSizeQtyAvailabilityQuery(t) {
    const trimmed = (t || '').trim();
    if (!trimmed) return false;
    if (/^(xs|s|m|l|xl|xxl|2xl|xxxl|3xl)$/i.test(trimmed)) return true;
    if (SIZE_NUMERIC_PATTERN.test(trimmed)) return true;
    if (SIZE_LETTER_TOKEN_PATTERN.test(trimmed)) return true;
    if (SIZE_SML_WITH_WORD_PATTERN.test(trimmed)) return true;
    if (MEASUREMENT_PATTERN.test(trimmed) && /\d/.test(trimmed)) return true;
    if (QTY_UNIT_PATTERN.test(trimmed)) return true;
    if (QTY_WANT_PATTERN.test(trimmed)) return true;
    // Bare clothing-size number as the entire message, e.g. "38", "40" — restricted to a
    // plausible chest/waist size range so it can't swallow unrelated bare numbers.
    if (/^\d{2}$/.test(trimmed)) {
        const n = parseInt(trimmed, 10);
        if (n >= 28 && n <= 50) return true;
    }
    return false;
}

// Short-lived in-memory cache for getProducts() to reduce Supabase Postgres egress
let productsCache = null;
let productsCacheTime = 0;
let productsFetchPromise = null;
const PRODUCTS_CACHE_TTL = 30000; // 30-second TTL

export function clearProductsCache() {
    productsCache = null;
    productsCacheTime = 0;
    productsFetchPromise = null;
}

export async function getProducts() {
    const now = Date.now();
    if (productsCache && (now - productsCacheTime < PRODUCTS_CACHE_TTL)) {
        return productsCache;
    }

    if (productsFetchPromise) {
        return await productsFetchPromise;
    }

    productsFetchPromise = (async () => {
        try {
            // 'id' is a tiebreaker: rows sharing the same created_at (common with bulk imports)
            // otherwise have no guaranteed order between queries, which let the product array
            // order drift between requests and desync collage images (see prepareProductsPageResponse).
            // status='publish' — defense in depth on top of handleWooWebhook and syncProducts
            // (api/products.js) only ever writing/keeping published rows: guarantees the bot can
            // never surface a draft/trashed/pending product even in the window before the owner's
            // next dashboard Refresh reconciles one away.
            let allRows = [];
            let from = 0;
            const batchSize = 1000;
            while (true) {
                const { data: page, error } = await supabase
                    .from('products')
                    .select('id, name, code, category, categories, pattern, color, price, stock, sizes, image_uri, permalink')
                    .eq('status', 'publish')
                    .order('created_at', { ascending: true })
                    .order('id', { ascending: true })
                    .range(from, from + batchSize - 1);

                if (error) throw error;
                if (!page || page.length === 0) break;
                allRows = allRows.concat(page);
                if (page.length < batchSize) break;
                from += batchSize;
            }

            const mapped = allRows.map(row => {
                const cat = row.category || 'General';
                const allCats = Array.isArray(row.categories) && row.categories.length > 0
                    ? row.categories
                    : [cat];

                let img = row.image_uri;
                if (img && img.includes('supercollections.in') && !img.includes('www.supercollections.in')) {
                    img = img.replace('://supercollections.in', '://www.supercollections.in');
                }

                return {
                    id: row.id,
                    name: row.name,
                    code: row.code,
                    category: cat,
                    categories: allCats,
                    pattern: row.pattern,
                    color: row.color,
                    price: row.price,
                    stock: row.stock,
                    sizes: row.sizes || [],
                    imageUri: img,
                    permalink: row.permalink || null
                };
            });

            productsCache = mapped;
            productsCacheTime = Date.now();
            return mapped;
        } catch (error) {
            console.error('❌ Error reading products:', error.message);
            if (productsCache !== null) {
                console.warn('⚠️ Supabase product fetch failed. Falling back to previous cached products.');
                return productsCache;
            }
            return [];
        } finally {
            productsFetchPromise = null;
        }
    })();

    return await productsFetchPromise;
}

export async function saveProducts(products) {
    try {
        for (const p of products) {
            const { error } = await supabase
                .from('products')
                .update({ stock: String(p.stock) })
                .eq('id', p.id);

            if (error) {
                console.error(`❌ Error updating stock for product ${p.id}:`, error.message);
            }
        }
        clearProductsCache();
    } catch (error) {
        console.error('❌ Error saving products:', error.message);
    }
}

export async function getOrders() {
    try {
        const { data, error } = await supabase
            .from('orders')
            .select('*')
            .order('date', { ascending: false, nullsFirst: false });

        if (error) throw error;

        return (data || []).map(dbRowToOrder);
    } catch (error) {
        console.error('❌ Error reading orders:', error.message);
        return [];
    }
}

export async function saveOrders(orders) {
    // saveOrders is called after mutating the in-memory array.
    // We upsert the full array so any status changes are persisted.
    try {
        for (const order of orders) {
            const { error } = await supabase
                .from('orders')
                .update({ status: order.status })
                .eq('id', order.id || order.orderId);

            if (error) {
                console.error(`❌ Error updating order status:`, error.message);
            }
        }
    } catch (error) {
        console.error('❌ Error saving orders:', error.message);
    }
}

// Strips the internal "WOO-" storage prefix so the order number shown back to the customer
// matches exactly what they saw in their original order confirmation and typed back (e.g.
// "WOO-4949" -> "4949") — see getOrderById above for why that prefix exists at all.
function displayOrderId(id) {
    return String(id || '').replace(/^WOO-/, '');
}

// ── helper for getOrders ──────────────────────────────────────
function dbRowToOrder(row) {
    const base = {
        id: row.id,
        status: row.status,
        customerPhone: row.customer_phone,
        customerName: row.customer_name,
        customerAddress: row.customer_address,
        items: row.items || [],
        totalPrice: row.total_price,
        date: row.date
    };
    if (row.order_id) base.orderId = row.order_id;
    if (row.shirt_name) base.shirtName = row.shirt_name;
    if (row.pant_name) base.pantName = row.pant_name;
    if (row.customer_details) base.customerDetails = row.customer_details;
    if (row.payment_method) base.paymentMethod = row.payment_method;
    return base;
}

// Look up a single order by its id (or legacy order_id column) for WhatsApp order tracking replies.
// WooCommerce-sourced orders are stored with id = "WOO-<wooOrderId>" (see buildOrderRow in
// woocommerce-order-webhook.js), but the order confirmation message shown to the customer displays
// the bare WooCommerce number ("Order #4949") — that's the only value the customer ever sees or
// types back. A bare numeric orderId is therefore also tried against "WOO-<orderId>" so those
// (the vast majority of real orders) resolve; ORD-<timestamp> ids from the WhatsApp-native
// checkout flow are already typed/extracted in full and match the plain id.eq. branch as before.
async function getOrderById(orderId) {
    try {
        const idStr = String(orderId);
        const filters = [`id.eq.${idStr}`, `order_id.eq.${idStr}`];
        if (/^\d+$/.test(idStr)) {
            filters.push(`id.eq.WOO-${idStr}`);
        }

        const { data, error } = await supabase
            .from('orders')
            .select('*')
            .or(filters.join(','))
            .limit(1);

        if (error) throw error;
        if (data && data.length > 0) return dbRowToOrder(data[0]);
        return null;
    } catch (error) {
        console.error('❌ Error looking up order by id:', error.message);
        return null;
    }
}

// =============================
// Chats Database Helpers  (async — Supabase)
// =============================

// Used for the chat list (dashboard sidebar) and the bot's per-message botPaused check —
// neither needs the (potentially large) `messages` JSONB blob, so it's left out of the
// select entirely rather than fetched and discarded. session_<phone> rows (bot session
// state, stored in this same table — see getSession/saveSession below) are filtered out
// at the query level with `.not(...)` instead of in JS after fetching every row.
// startDate/endDate (ISO timestamps, inclusive) optionally scope the result to chats whose
// last_updated falls in that range — used for the dashboard's "Active Chats" stat so it can
// reflect the selected date filter without the chats inbox itself losing access to older
// conversations (callers that need the full list just omit the args, as before).
// requireInboundMessage, when true, excludes rows whose `messages` array has no entry from
// the customer — e.g. a WooCommerce order-confirmation notification sent to someone who
// never actually messaged the bot. Uses a jsonb containment filter (`messages @> [{sender:
// "customer"}]`) so the (potentially large) messages blob still doesn't need to be selected
// or scanned in JS just to decide membership.
// IMPORTANT: PostgREST silently caps any unordered query at its project-level max-rows limit
// (1000 here) — with no .order() that cap was applied in whatever arbitrary order Postgres
// happened to scan rows in, NOT by recency, so a chat active minutes ago could be excluded
// from the result set while older ones made the cut (see the dashboard bug this fixed: a
// same-day active chat was missing from the inbox even though the data itself was fine).
// Ordering by last_updated DESC first means that if the cap still trims the result (the chats
// table can exceed 1000 real rows), it always trims the STALEST chats, never a live one.
export async function getChats(startDate, endDate, requireInboundMessage = false) {
    try {
        let query = supabase
            .from('chats')
            .select('customer_phone, customer_name, last_message, last_updated, bot_paused')
            .not('customer_phone', 'like', 'session_%')
            .order('last_updated', { ascending: false });

        if (startDate) query = query.gte('last_updated', startDate);
        if (endDate) query = query.lte('last_updated', endDate);
        // .contains() mis-serializes a jsonb array-of-objects value (sends it in postgres
        // array literal syntax instead of JSON, which Postgres then rejects with 22P02) —
        // .filter(..., 'cs', JSON.stringify(...)) sends the same `cs` containment operator
        // but with a proper JSON-encoded operand, which Postgres accepts.
        if (requireInboundMessage) query = query.filter('messages', 'cs', JSON.stringify([{ sender: 'customer' }]));

        const { data, error } = await query;

        if (error) throw error;

        // Return as an object keyed by customerPhone (same shape as the old chats.json)
        const chatsObj = {};
        for (const row of (data || [])) {
            chatsObj[row.customer_phone] = {
                customerPhone: row.customer_phone,
                customerName: row.customer_name,
                lastMessage: row.last_message,
                lastUpdated: row.last_updated,
                botPaused: row.bot_paused
            };
        }
        return chatsObj;
    } catch (error) {
        console.error('❌ Error reading chats:', error.message);
        return {};
    }
}

// Phone-filtered single-row lookup for one chat's full record (including its message
// history) — used by the chat detail view, which previously called getChats() and pulled
// every customer's full chat row just to pick one out of the resulting object.
export async function getChatByPhone(phone) {
    try {
        const { data, error } = await supabase
            .from('chats')
            .select('*')
            .eq('customer_phone', phone)
            .maybeSingle();

        if (error) throw error;
        if (!data) return null;

        return {
            customerPhone: data.customer_phone,
            customerName: data.customer_name,
            lastMessage: data.last_message,
            lastUpdated: data.last_updated,
            botPaused: data.bot_paused,
            messages: data.messages || []
        };
    } catch (error) {
        console.error(`❌ Error reading chat for ${phone}:`, error.message);
        return null;
    }
}

export async function saveChats(chats) {
    try {
        for (const phone of Object.keys(chats)) {
            const chat = chats[phone];
            const { error } = await supabase
                .from('chats')
                .upsert({
                    customer_phone: phone,
                    customer_name: chat.customerName || 'Customer',
                    last_message: chat.lastMessage || '',
                    last_updated: chat.lastUpdated || new Date().toISOString(),
                    bot_paused: chat.botPaused || false,
                    messages: chat.messages || []
                }, { onConflict: 'customer_phone' });

            if (error) {
                console.error(`❌ Error saving chat for ${phone}:`, error.message);
            }
        }
    } catch (error) {
        console.error('❌ Error saving chats:', error.message);
    }
}

export async function getSession(phone) {
    try {
        const { data, error } = await supabase
            .from('chats')
            .select('last_message')
            .eq('customer_phone', `session_${phone}`)
            .maybeSingle();

        if (error) throw error;

        if (data && data.last_message) {
            return JSON.parse(data.last_message);
        }
    } catch (err) {
        console.error(`❌ Error reading session for ${phone}:`, err.message);
    }

    return {
        state: "AWAITING_SUBCATEGORY_SELECTION",
        cart: [],
        history: [],
        searchProducts: [],
        selectedColor: null,
        selectedSize: null,
        lastRecommendation: null,
        awaitingRecommendationResponse: false,
        awaitingCartAdditionConfirmation: false,
        pendingProduct: null,
        orderingQueue: [],
        pendingSelections: {},
        pendingOrder: [],
        fromCrossSell: false,
        crossSellShown: false,
        cartCrossSellShown: false
    };
}

export async function saveSession(phone, session) {
    try {
        const { error } = await supabase
            .from('chats')
            .upsert({
                customer_phone: `session_${phone}`,
                customer_name: 'Session State',
                last_message: JSON.stringify(session),
                last_updated: new Date().toISOString(),
                bot_paused: false,
                messages: []
            }, { onConflict: 'customer_phone' });

        if (error) throw error;
    } catch (err) {
        console.error(`❌ Error saving session for ${phone}:`, err.message);
    }
}

export async function deleteSession(phone) {
    try {
        const { error } = await supabase
            .from('chats')
            .delete()
            .eq('customer_phone', `session_${phone}`);

        if (error) throw error;
    } catch (err) {
        console.error(`❌ Error deleting session for ${phone}:`, err.message);
    }
}

// =============================
// Per-customer session lock
// =============================
// getSession/saveSession do a plain read-then-write of the whole session blob,
// which races when two webhook POSTs for the same customer overlap (e.g. two
// quick messages). acquireSessionLock claims the row with a single conditional
// UPDATE — Postgres serializes concurrent UPDATEs on the same row, so only one
// caller's WHERE clause can match at a time, making the claim atomic without a
// separate lock manager. A TTL lets a lock left behind by a crashed/timed-out
// invocation be reclaimed instead of permanently wedging that customer.
const SESSION_LOCK_TTL_MS = 15000;
const SESSION_LOCK_RETRY_DELAY_MS = 1500;
const SESSION_LOCK_MAX_RETRIES = 5;

async function acquireSessionLock(phone) {
    const key = `session_${phone}`;
    const nowIso = new Date().toISOString();
    const staleIso = new Date(Date.now() - SESSION_LOCK_TTL_MS).toISOString();

    try {
        // Make sure the row exists before attempting the conditional claim below.
        // ignoreDuplicates means this is a no-op (does not touch locked_at) if the row is already there.
        await supabase
            .from('chats')
            .upsert(
                { customer_phone: key, customer_name: 'Session State' },
                { onConflict: 'customer_phone', ignoreDuplicates: true }
            );

        const { data, error } = await supabase
            .from('chats')
            .update({ locked_at: nowIso })
            .eq('customer_phone', key)
            .or(`locked_at.is.null,locked_at.lt.${staleIso}`)
            .select('customer_phone');

        if (error) throw error;
        return Array.isArray(data) && data.length > 0;
    } catch (err) {
        console.error(`❌ Error acquiring session lock for ${phone}:`, err.message);
        return false;
    }
}

async function releaseSessionLock(phone) {
    try {
        const { error } = await supabase
            .from('chats')
            .update({ locked_at: null })
            .eq('customer_phone', `session_${phone}`);
        if (error) throw error;
    } catch (err) {
        console.error(`❌ Error releasing session lock for ${phone}:`, err.message);
    }
}

// Waits for another in-flight request for this customer to finish. Returns true if
// the lock was acquired (caller must release it); false if it gave up after retrying
// and is proceeding unlocked (fail-open, so a stuck/crashed lock can't drop messages forever).
async function waitForSessionLock(phone) {
    for (let attempt = 0; attempt < SESSION_LOCK_MAX_RETRIES; attempt++) {
        if (await acquireSessionLock(phone)) return true;
        console.log(`[Lock] Session for ${phone} busy, retrying (${attempt + 1}/${SESSION_LOCK_MAX_RETRIES})...`);
        await new Promise(resolve => setTimeout(resolve, SESSION_LOCK_RETRY_DELAY_MS));
    }
    console.warn(`[Lock] Could not acquire session lock for ${phone} after ${SESSION_LOCK_MAX_RETRIES} retries — proceeding without lock.`);
    return false;
}

export async function logChatMessage(customerPhone, sender, text, type = 'text', imageUrl = null, messageId = null) {
    try {
        // Fetch current row (or create default)
        const { data: rows, error: fetchError } = await supabase
            .from('chats')
            .select('*')
            .eq('customer_phone', customerPhone)
            .maybeSingle();

        if (fetchError) throw fetchError;

        const existing = rows || {
            customer_phone: customerPhone,
            customer_name: 'Customer',
            last_message: '',
            last_updated: new Date().toISOString(),
            bot_paused: false,
            messages: []
        };

        // Try to resolve customer name from active session in database
        let customerName = existing.customer_name;
        const dbSession = await getSession(customerPhone);
        if (dbSession?.orderDetails?.customerName) {
            customerName = dbSession.orderDetails.customerName;
        }

        // Append message to history (no truncation to preserve complete chat history)
        const messages = Array.isArray(existing.messages) ? existing.messages : [];
        messages.push({
            sender,
            type,
            text,
            imageUrl,
            messageId,
            timestamp: new Date().toISOString()
        });

        const lastMessage = type === 'image' ? `📷 Image${text ? ': ' + text : ''}` : text;

        const { error: upsertError } = await supabase
            .from('chats')
            .upsert({
                customer_phone: customerPhone,
                customer_name: customerName,
                last_message: lastMessage,
                last_updated: new Date().toISOString(),
                bot_paused: existing.bot_paused,
                messages
            }, { onConflict: 'customer_phone' });

        if (upsertError) throw upsertError;
    } catch (error) {
        console.error('❌ Error logging chat message:', error.message);
    }
}

// =============================
// WhatsApp API Helpers
// =============================

async function sendRequest(payload) {
    // ── Guard: env vars missing ──────────────────────────────────────
    if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
        console.error('❌ [sendRequest] BLOCKED — env vars missing!');
        console.error('   WHATSAPP_TOKEN  :', WHATSAPP_TOKEN ? 'SET' : '❌ MISSING');
        console.error('   PHONE_NUMBER_ID :', PHONE_NUMBER_ID ? 'SET' : '❌ MISSING');
        return;
    }

    const url = `https://graph.facebook.com/v18.0/${PHONE_NUMBER_ID}/messages`;

    console.log(`[BOT -> USER] ▶ Sending to ${payload.to} | type=${payload.type}`);
    console.log(`[BOT -> USER]   URL: ${url}`);
    console.log(`[BOT -> USER]   Token starts: ${WHATSAPP_TOKEN.slice(0, 15)}...`);

    try {
        const response = await axios.post(url, {
            messaging_product: 'whatsapp',
            ...payload
        }, {
            headers: {
                Authorization: `Bearer ${WHATSAPP_TOKEN}`,
                'Content-Type': 'application/json'
            }
        });
        console.log(`[BOT -> USER] ✅ Success! message_id:`, response.data?.messages?.[0]?.id);
        return response.data;
    } catch (error) {
        console.error('❌ [sendRequest] WhatsApp API Error!');
        console.error('   HTTP Status  :', error.response?.status);
        console.error('   Error body   :', JSON.stringify(error.response?.data, null, 2));
        console.error('   Raw message  :', error.message);

        try {
            await supabase.from('chats').upsert({
                customer_phone: `error_${payload.to}`,
                customer_name: 'WhatsApp API Error',
                last_message: JSON.stringify({
                    status: error.response?.status,
                    data: error.response?.data,
                    message: error.message
                }),
                last_updated: new Date().toISOString(),
                bot_paused: false,
                messages: []
            }, { onConflict: 'customer_phone' });
        } catch (dbErr) {
            console.error('❌ Failed to save error to Supabase:', dbErr.message);
        }
    }
}

async function sendList(to, bodyText, buttonText, sections, headerText = null, footerText = null) {
    const finalSections = sections ? JSON.parse(JSON.stringify(sections)) : [];
    const interactive = {
        type: 'list',
        body: { text: bodyText },
        action: {
            button: buttonText,
            sections: finalSections
        }
    };
    if (headerText) {
        interactive.header = { type: 'text', text: headerText };
    }
    if (footerText) {
        interactive.footer = { text: footerText };
    }
    return await sendRequest({
        to,
        type: 'interactive',
        interactive
    });
}

export async function sendText(to, text) {
    const formattedTo = String(to || '').replace(/\D/g, '');
    const url = `https://graph.facebook.com/v18.0/${PHONE_NUMBER_ID}/messages`;
    const payload = {
        messaging_product: 'whatsapp',
        to: formattedTo,
        type: 'text',
        text: { body: text }
    };

    try {
        console.log(`[sendText] Request URL: ${url}`);
        console.log(`[sendText] Phone number: ${to}`);
        console.log(`[sendText] Payload being sent:`, JSON.stringify(payload, null, 2));

        if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
            throw new Error(`Environment variables missing! WHATSAPP_TOKEN: ${WHATSAPP_TOKEN ? 'exists' : 'missing'}, PHONE_NUMBER_ID: ${PHONE_NUMBER_ID ? 'exists' : 'missing'}`);
        }

        const response = await axios.post(url, payload, {
            headers: {
                Authorization: `Bearer ${WHATSAPP_TOKEN}`,
                'Content-Type': 'application/json'
            }
        });

        console.log(`[sendText] Meta API response:`, JSON.stringify(response.data, null, 2));
        return response.data;
    } catch (error) {
        if (error.response) {
            console.error(`[sendText] Meta API errors:`, JSON.stringify(error.response.data, null, 2));
        } else {
            console.error(`[sendText] Error message:`, error.message);
        }
        console.error(`[sendText] Full error stack:`, error.stack || error);
        throw error;
    }
}

// Rich welcome card (logo + contact info + "Visit Website" CTA button) sent on greeting.
// Throws on failure so the caller can fall back to the plain text welcome message.
export async function sendCtaUrlWelcomeMessage(to) {
    const url = `https://graph.facebook.com/v18.0/${PHONE_NUMBER_ID}/messages`;
    const payload = {
        messaging_product: 'whatsapp',
        to,
        type: 'interactive',
        interactive: {
            type: 'cta_url',
            header: {
                type: 'image',
                image: { link: process.env.STORE_LOGO_URL }
            },
            body: {
                text: "Hi 👋 Welcome to *Super Collections*!\n\n📞 WhatsApp: +91 8668066503 / +91 7418755096\n🌐 supercollections.in"
            },
            footer: {
                text: "127 Srinivasa Street, Udumalpet - 642126"
            },
            action: {
                name: 'cta_url',
                parameters: {
                    display_text: 'Visit Website',
                    url: addWhatsAppUTM('http://supercollections.in')
                }
            }
        }
    };

    if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
        throw new Error(`Environment variables missing! WHATSAPP_TOKEN: ${WHATSAPP_TOKEN ? 'exists' : 'missing'}, PHONE_NUMBER_ID: ${PHONE_NUMBER_ID ? 'exists' : 'missing'}`);
    }

    console.log(`[sendCtaUrlWelcomeMessage] Payload being sent:`, JSON.stringify(payload, null, 2));

    const response = await axios.post(url, payload, {
        headers: {
            Authorization: `Bearer ${WHATSAPP_TOKEN}`,
            'Content-Type': 'application/json'
        }
    });

    console.log(`[sendCtaUrlWelcomeMessage] Meta API response:`, JSON.stringify(response.data, null, 2));
    return response.data;
}

// Generic cta_url card used to send a customer to a subcategory's page on supercollections.in
// (see prepareProductsPageResponse's ctaOptions branch). Throws on failure so the caller can log
// it instead of silently dropping the message.
export async function sendCtaUrlMessage(to, bodyText, displayText, url) {
    const apiUrl = `https://graph.facebook.com/v18.0/${PHONE_NUMBER_ID}/messages`;
    const payload = {
        messaging_product: 'whatsapp',
        to,
        type: 'interactive',
        interactive: {
            type: 'cta_url',
            body: { text: bodyText },
            action: {
                name: 'cta_url',
                parameters: {
                    display_text: displayText,
                    url
                }
            }
        }
    };

    if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
        throw new Error(`Environment variables missing! WHATSAPP_TOKEN: ${WHATSAPP_TOKEN ? 'exists' : 'missing'}, PHONE_NUMBER_ID: ${PHONE_NUMBER_ID ? 'exists' : 'missing'}`);
    }

    console.log(`[sendCtaUrlMessage] Payload being sent:`, JSON.stringify(payload, null, 2));

    const response = await axios.post(apiUrl, payload, {
        headers: {
            Authorization: `Bearer ${WHATSAPP_TOKEN}`,
            'Content-Type': 'application/json'
        }
    });

    console.log(`[sendCtaUrlMessage] Meta API response:`, JSON.stringify(response.data, null, 2));
    return response.data;
}

// Hosts we'll fetch on the store's behalf for /api/image-proxy — keeps the proxy from being an
// open relay for arbitrary URLs.
const PROXY_ALLOWED_HOSTS = new Set(['www.supercollections.in', 'supercollections.in']);

// cta_url interactive headers require Meta's own servers to fetch the image by link (passing a
// media id instead gets rejected with "header image must contain link" — error 131008), but
// Meta's fetcher gets a 503 trying to reach supercollections.in directly even though the same URL
// is reachable from here (error 131053). Rewriting the link to point at our own /api/image-proxy
// route sidesteps that: Meta fetches from our already-reachable Vercel domain, and we do the real
// fetch to supercollections.in server-side, where it works.
const getProxiedImageUrl = (rawUrl) => {
    if (!rawUrl) return rawUrl;
    try {
        const parsed = new URL(rawUrl);
        if (!PROXY_ALLOWED_HOSTS.has(parsed.hostname)) {
            return rawUrl;
        }
    } catch {
        return rawUrl;
    }
    const base = process.env.PUBLIC_BASE_URL ||
        (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null);
    if (!base) return rawUrl;
    return `${base}/api/image-proxy?url=${encodeURIComponent(rawUrl)}`;
};

// Express handler for GET /api/image-proxy?url=<supercollections.in image URL> — fetches the
// image server-side (where supercollections.in is reachable) and re-serves the bytes, so Meta's
// WhatsApp media fetcher can pull it from our domain instead of failing against the store's host.
export async function handleImageProxy(req, res) {
    const target = req.query?.url;
    if (!target) {
        res.status(400).send('Missing url parameter');
        return;
    }

    let parsed;
    try {
        parsed = new URL(target);
    } catch {
        res.status(400).send('Invalid url parameter');
        return;
    }

    if (!PROXY_ALLOWED_HOSTS.has(parsed.hostname)) {
        res.status(403).send('Host not allowed');
        return;
    }

    try {
        let fetchTarget = target;
        if (fetchTarget.includes('supercollections.in') && !fetchTarget.includes('www.supercollections.in')) {
            fetchTarget = fetchTarget.replace('://supercollections.in', '://www.supercollections.in');
        }
        const imageRes = await axios.get(fetchTarget, {
            responseType: 'arraybuffer',
            timeout: 15000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Referer': 'https://www.supercollections.in/',
                'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
            }
        });
        res.set('Content-Type', imageRes.headers['content-type'] || 'image/jpeg');
        res.set('Cache-Control', 'public, max-age=86400');
        res.send(Buffer.from(imageRes.data));
    } catch (err) {
        console.error('[image-proxy] Failed to fetch upstream image:', err.message);
        res.status(502).send('Upstream fetch failed');
    }
}

// Per-product "See More" card used for SEARCH results (see buildProductCardsPageResponse) —
// same cta_url shape as sendCtaUrlMessage but with an image header showing that product's photo.
// imageUrl may be null (no resolvable image for this product); the header is omitted rather than
// sent with a broken link. Throws on failure so the caller can catch/log per-card instead of one
// broken card aborting the rest of the result page.
export async function sendProductCtaCard(to, imageUrl, bodyText, displayText, url) {
    const apiUrl = `https://graph.facebook.com/v18.0/${PHONE_NUMBER_ID}/messages`;
    const interactive = {
        type: 'cta_url',
        body: { text: bodyText },
        action: {
            name: 'cta_url',
            parameters: {
                display_text: displayText,
                url
            }
        }
    };
    if (imageUrl) {
        interactive.header = { type: 'image', image: { link: getProxiedImageUrl(imageUrl) } };
    }

    const payload = {
        messaging_product: 'whatsapp',
        to,
        type: 'interactive',
        interactive
    };

    if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
        throw new Error(`Environment variables missing! WHATSAPP_TOKEN: ${WHATSAPP_TOKEN ? 'exists' : 'missing'}, PHONE_NUMBER_ID: ${PHONE_NUMBER_ID ? 'exists' : 'missing'}`);
    }

    console.log(`[sendProductCtaCard] Sending card -> url=${url} image=${imageUrl || 'none'}`);

    const response = await axios.post(apiUrl, payload, {
        headers: {
            Authorization: `Bearer ${WHATSAPP_TOKEN}`,
            'Content-Type': 'application/json'
        }
    });

    console.log(`[sendProductCtaCard] Meta API response:`, JSON.stringify(response.data, null, 2));
    return response.data;
}

// Video guide card (cta_url to Drive video) sent as part of the greeting sequence.
// Throws on failure so the caller can fall back to the plain text welcome message.
export async function sendVideoGuideCard(to) {
    const url = `https://graph.facebook.com/v18.0/${PHONE_NUMBER_ID}/messages`;
    const payload = {
        messaging_product: 'whatsapp',
        to,
        type: 'interactive',
        interactive: {
            type: 'cta_url',
            header: {
                type: 'text',
                text: '📹 Need Help Ordering?'
            },
            body: {
                text: 'Having trouble placing an order? Watch our step-by-step video guide.'
            },
            action: {
                name: 'cta_url',
                parameters: {
                    display_text: 'Watch Video',
                    url: 'https://drive.google.com/file/d/1wXwDqhYUpB_uv6v38kl9Gdh6mX2fTykG/view?usp=drivesdk'
                }
            }
        }
    };

    if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
        throw new Error(`Environment variables missing! WHATSAPP_TOKEN: ${WHATSAPP_TOKEN ? 'exists' : 'missing'}, PHONE_NUMBER_ID: ${PHONE_NUMBER_ID ? 'exists' : 'missing'}`);
    }

    console.log(`[sendVideoGuideCard] Payload being sent:`, JSON.stringify(payload, null, 2));

    try {
        const response = await axios.post(url, payload, {
            headers: {
                Authorization: `Bearer ${WHATSAPP_TOKEN}`,
                'Content-Type': 'application/json'
            }
        });
        console.log(`[sendVideoGuideCard] Meta API response:`, JSON.stringify(response.data, null, 2));
        return response.data;
    } catch (error) {
        console.error(`[sendVideoGuideCard] Meta API error response:`, JSON.stringify(error.response?.data || error.message, null, 2));
        throw error;
    }
}

// Native WhatsApp location message (store pin) sent as part of the greeting sequence.
// Throws on failure so the caller can fall back to the plain text welcome message.
export async function sendLocationCard(to) {
    const url = `https://graph.facebook.com/v18.0/${PHONE_NUMBER_ID}/messages`;
    const payload = {
        messaging_product: 'whatsapp',
        to,
        type: 'location',
        location: {
            latitude: Number(process.env.STORE_LATITUDE),
            longitude: Number(process.env.STORE_LONGITUDE),
            name: 'Super Collections',
            address: '127 Srinivasa Street, Udumalpet - 642126'
        }
    };

    if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
        throw new Error(`Environment variables missing! WHATSAPP_TOKEN: ${WHATSAPP_TOKEN ? 'exists' : 'missing'}, PHONE_NUMBER_ID: ${PHONE_NUMBER_ID ? 'exists' : 'missing'}`);
    }

    console.log(`[sendLocationCard] Payload being sent:`, JSON.stringify(payload, null, 2));

    try {
        const response = await axios.post(url, payload, {
            headers: {
                Authorization: `Bearer ${WHATSAPP_TOKEN}`,
                'Content-Type': 'application/json'
            }
        });
        console.log(`[sendLocationCard] Meta API response:`, JSON.stringify(response.data, null, 2));
        return response.data;
    } catch (error) {
        console.error(`[sendLocationCard] Meta API error response:`, JSON.stringify(error.response?.data || error.message, null, 2));
        throw error;
    }
}

export async function uploadMedia(imageUrl) {
    try {
        console.log(`[uploadMedia] Downloading image from WooCommerce: ${imageUrl}`);
        let fetchUrl = imageUrl;
        if (fetchUrl && fetchUrl.includes('supercollections.in') && !fetchUrl.includes('www.supercollections.in')) {
            fetchUrl = fetchUrl.replace('://supercollections.in', '://www.supercollections.in');
        }
        const imageRes = await axios.get(fetchUrl, {
            responseType: 'arraybuffer',
            timeout: 15000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Referer': 'https://www.supercollections.in/',
                'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
            }
        });
        const contentType = imageRes.headers['content-type'] || 'image/jpeg';

        console.log(`[uploadMedia] Creating native Blob and FormData for upload`);
        const formData = new FormData();
        const blob = new Blob([imageRes.data], { type: contentType });

        let filename = 'image.jpg';
        try {
            const urlObj = new URL(imageUrl);
            filename = urlObj.pathname.split('/').pop() || 'image.jpg';
        } catch (_) { }

        formData.append('file', blob, filename);
        formData.append('messaging_product', 'whatsapp');
        formData.append('type', contentType);

        const uploadUrl = `https://graph.facebook.com/v18.0/${PHONE_NUMBER_ID}/media`;
        console.log(`[uploadMedia] Sending POST to Meta Media API: ${uploadUrl}`);

        const res = await axios.post(uploadUrl, formData, {
            headers: {
                Authorization: `Bearer ${WHATSAPP_TOKEN}`,
                'Content-Type': 'multipart/form-data'
            }
        });

        console.log(`[uploadMedia] ✅ Media uploaded successfully! ID: ${res.data?.id}`);
        return res.data?.id;
    } catch (err) {
        console.error('❌ [uploadMedia] Error uploading media:', err.message);
        if (err.response) {
            console.error('   Meta Upload Error response:', JSON.stringify(err.response.data, null, 2));
        }
        return null;
    }
}

export async function sendImage(to, imageUrl, caption = '') {
    console.log(`[sendImage] Processing image send request to ${to} for ${imageUrl}`);

    // First try uploading to Meta to obtain a media_id
    const mediaId = await uploadMedia(imageUrl);

    if (mediaId) {
        console.log(`[sendImage] Sending image via Meta media id: ${mediaId}`);
        await sendRequest({ to, type: 'image', image: { id: mediaId, caption } });
    } else {
        // Fallback to link if upload failed
        console.log(`[sendImage] Falling back to sending via direct link: ${imageUrl}`);
        await sendRequest({ to, type: 'image', image: { link: imageUrl, caption } });
    }
}

async function sendButtons(to, bodyText, buttons, options = {}) {
    const { addCancel = true } = options;
    const finalButtons = buttons ? [...buttons] : [];
    const hasCancel = finalButtons.some(b =>
        b.id === 'cancel_shopping' ||
        b.id.toLowerCase().includes('cancel') ||
        b.title.toLowerCase().includes('cancel') ||
        ['cancel_continue_shopping', 'cancel_exit_shopping', 'cancel_clear_exit', 'cancel_checkout'].includes(b.id)
    );
    if (addCancel && !hasCancel) {
        finalButtons.push({ id: 'cancel_shopping', title: '❌ Cancel' });
    }

    if (finalButtons.length <= 3) {
        return await sendRequest({
            to,
            type: 'interactive',
            interactive: {
                type: 'button',
                body: { text: bodyText },
                action: {
                    buttons: finalButtons.map(b => ({
                        type: 'reply',
                        reply: { id: b.id, title: b.title }
                    }))
                }
            }
        });
    } else {
        // Fallback: convert to list message
        const sections = [
            {
                title: "Options",
                rows: finalButtons.map((b, idx) => ({
                    id: b.id,
                    title: b.title.substring(0, 24),
                    description: `Select option: ${b.title}`
                }))
            }
        ];
        return await sendList(to, bodyText, "Select Option", sections);
    }
}

// =============================
// Intent Detection (moved below helpers to support routing)

// =============================
// Pure JS Sales Flow (Gemini Removed)
// =============================

// Normalize user query by correcting common spelling variations and typos
const normalizeQuery = (queryText) => {
    let t = (queryText || '').toLowerCase().trim();
    t = t.replace(/\bboot\s+cuts?\b/g, 'bootcut');

    const replacements = {
        'shit': 'shirt',
        'shits': 'shirts',
        'shrit': 'shirt',
        'shrits': 'shirts',
        'phant': 'pant',
        'phants': 'pants',
        'lenin': 'linen',
        'coton': 'cotton',
        'palin': 'plain',
        'tshirt': 't-shirt',
        'boot-cut': 'bootcut',
        'tarck': 'track',
        'tarcks': 'tracks',
        'trak': 'track',
        'traks': 'tracks',
    };

    let words = t.split(/\s+/);
    words = words.map(w => replacements[w] || w);
    return words.join(' ');
};

// Normalize size strings to a standardized format (strip spaces, dashes, underscores, and the word "size")
const normalizeSize = (s) => {
    if (!s) return '';
    return s.toLowerCase()
        .replace(/\s+/g, '')
        .replace(/size/g, '')
        .replace(/[-_]/g, '')
        .trim();
};

// Parse product selections from user message
function parseProductSelections(text) {
    if (text.includes('-')) {
        return [];
    }
    const matches = text.match(/\b\d+\b/g);
    if (!matches) return [];
    return [...new Set(matches.map(num => parseInt(num, 10)))];
};

// Salesperson classification rules based on name and category
const getProductTag = (product) => {
    const name = (product.name || '').toLowerCase();
    const category = (product.category || '').toLowerCase();

    // 1. Pants, Jeans, Tracks, Cargos
    if (name.includes('formal pant') || category.includes('formal pant')) {
        return 'FORMAL_PANT';
    }
    if (name.includes('cargo') || category.includes('cargo')) {
        return 'CARGO_PANT';
    }
    if (name.includes('track') || name.includes('trach') || category.includes('track') || category.includes('trach')) {
        return 'TRACK_PANT';
    }
    if (name.includes('jeans') || category.includes('jeans')) {
        return 'JEANS';
    }
    if (name.includes('cotton pant') || name.includes('chinos') || category.includes('cotton pant')) {
        return 'COTTON_PANT';
    }
    if (name.includes('pant') || name.includes('phant') || category.includes('pant') || category.includes('pants')) {
        return 'PANT';
    }

    // 2. Shirts and T-Shirts
    if (name.includes('football') || name.includes('jersey') || name.includes('neymar') || name.includes('dhoni') || name.includes('ronaldo') || name.includes('ipl') || category.includes('jersey')) {
        return 'SPORTS_JERSEY';
    }
    if (name.includes('formal shirt') || category.includes('formal shirt')) {
        return 'FORMAL_SHIRT';
    }
    if (name.includes('casual shirt') || category.includes('casual shirt') || name.includes('linen') || name.includes('cotton') || name.includes('plain shirt') || name.includes('printed shirt') || category.includes('lenin') || category.includes('linen')) {
        return 'CASUAL_SHIRT';
    }
    if (name.includes('t-shirt') || name.includes('tshirt') || name.includes('polo') || category.includes('t-shirt') || category.includes('tshirt') || category.includes('t-shirts')) {
        return 'TSHIRT';
    }
    if (name.includes('hood') || category.includes('hood')) {
        return 'HOODY';
    }
    if (name.includes('shirt') || category.includes('shirt') || category.includes('shirts')) {
        return 'SHIRT';
    }

    return 'OTHER';
};

// Target recommendation pairing tags
const getTargetRecommendationTags = (tag) => {
    switch (tag) {
        case 'HOODY':
            return ['JEANS', 'TRACK_PANT', 'CARGO_PANT'];
        case 'FORMAL_SHIRT':
            return ['FORMAL_PANT', 'PANT'];
        case 'CASUAL_SHIRT':
            return ['JEANS', 'COTTON_PANT', 'PANT'];
        case 'TSHIRT':
            return ['TRACK_PANT'];
        case 'FORMAL_PANT':
            return ['FORMAL_SHIRT', 'SHIRT'];
        case 'CARGO_PANT':
            return ['TRACK_PANT', 'TSHIRT'];
        case 'TRACK_PANT':
            return ['TSHIRT'];
        case 'JEANS':
        case 'COTTON_PANT':
            return ['CASUAL_SHIRT', 'SHIRT'];
        case 'SHIRT':
            return ['PANT', 'JEANS', 'COTTON_PANT', 'CARGO_PANT'];
        case 'PANT':
            return ['CASUAL_SHIRT', 'SHIRT', 'TSHIRT'];
        case 'SPORTS_JERSEY':
            return ['TRACK_PANT'];
        default:
            return [];
    }
};

// Strips a trailing "(color)" variant suffix, e.g. "five sleeve t shirt (black)" -> "five sleeve t shirt".
const stripVariantSuffix = (name) => (name || '').toLowerCase().replace(/\s*\([^)]*\)\s*$/, '').trim();

// Helper to retrieve fallback/self-healing image URI if the database row has 'null' or missing image.
// Exported for lib/intents.js's colour-context matcher (see matchColorQuery), which needs the same
// fuzzy image-fallback chain a normal product-card reply gets — not just a bare product.imageUri check.
export const getProductImageUri = (product, allProducts = []) => {
    const directUri = product.imageUri || product.image_uri;
    if (directUri && directUri.startsWith('http') && directUri !== 'null' && directUri !== 'undefined') {
        return directUri;
    }

    const prodTag = getProductTag(product);

    // Try to find a duplicate entry with the same name that has a valid WooCommerce image URL
    const backup = allProducts.find(p =>
        p.name === product.name &&
        getProductTag(p) === prodTag &&
        p.imageUri && p.imageUri.startsWith('http') && p.imageUri !== 'null' && p.imageUri !== 'undefined'
    );
    if (backup) return getProductImageUri(backup, allProducts);

    // Same base name ignoring a trailing "(color)" suffix — catches generic/parent rows (e.g. a
    // plain "five sleeve t shirt" row with no image of its own, created by a sync/search gap)
    // that share a name root with color-specific siblings (e.g. "five sleeve t shirt (black)")
    // which do have a valid image.
    const baseName = stripVariantSuffix(product.name);
    if (baseName) {
        const backupBase = allProducts.find(p =>
            p.id !== product.id &&
            stripVariantSuffix(p.name) === baseName &&
            getProductTag(p) === prodTag &&
            p.imageUri && p.imageUri.startsWith('http') && p.imageUri !== 'null' && p.imageUri !== 'undefined'
        );
        if (backupBase) return getProductImageUri(backupBase, allProducts);
    }

    // Fuzzier match: same category and color
    const backup2 = allProducts.find(p =>
        p.category === product.category &&
        p.color === product.color &&
        getProductTag(p) === prodTag &&
        p.imageUri && p.imageUri.startsWith('http') && p.imageUri !== 'null' && p.imageUri !== 'undefined'
    );
    if (backup2) return getProductImageUri(backup2, allProducts);

    // Fuzzier match 2: same tag, shares color keyword
    const hasColor = product.color || (product.name || '').toLowerCase().match(/(?:white|black|red|blue|green|grey|gray|navy|sandal|yellow|pink|orange|purple|violet|cream|lavender|brown|khaki|olive)/)?.[0];
    if (hasColor) {
        const backup3 = allProducts.find(p => {
            if (p.id === product.id) return false;
            if (getProductTag(p) !== prodTag) return false;
            if (!p.imageUri || !p.imageUri.startsWith('http') || p.imageUri === 'null' || p.imageUri === 'undefined') return false;

            const pColor = p.color || (p.name || '').toLowerCase().match(/(?:white|black|red|blue|green|grey|gray|navy|sandal|yellow|pink|orange|purple|violet|cream|lavender|brown|khaki|olive)/)?.[0];
            return pColor === hasColor;
        });
        if (backup3) {
            return getProductImageUri(backup3, allProducts);
        }
    }

    return null;
};

// Recommendation engine linking tags and categories
const COLOR_MATCHES = {
    'white': ['black', 'navy', 'blue', 'grey', 'gray', 'green', 'olive', 'red', 'maroon', 'wine', 'pink', 'purple', 'khaki', 'brown', 'sandal', 'beige', 'cream'],
    'black': ['white', 'grey', 'gray', 'red', 'maroon', 'wine', 'yellow', 'blue', 'sky blue', 'khaki', 'sandal', 'beige', 'cream', 'olive', 'green'],
    'navy': ['white', 'grey', 'gray', 'sandal', 'beige', 'cream', 'khaki', 'yellow', 'pink', 'light pink', 'sky blue', 'red'],
    'blue': ['white', 'black', 'grey', 'gray', 'sandal', 'beige', 'cream', 'khaki'],
    'sky blue': ['white', 'black', 'grey', 'gray', 'navy', 'khaki', 'sandal', 'beige', 'cream', 'dark green'],
    'grey': ['black', 'white', 'navy', 'blue', 'red', 'maroon', 'wine', 'pink', 'olive', 'green', 'khaki', 'sandal', 'beige', 'cream'],
    'gray': ['black', 'white', 'navy', 'blue', 'red', 'maroon', 'wine', 'pink', 'olive', 'green', 'khaki', 'sandal', 'beige', 'cream'],
    'red': ['black', 'white', 'grey', 'gray', 'navy', 'sandal', 'beige', 'cream', 'khaki'],
    'maroon': ['black', 'white', 'grey', 'gray', 'navy', 'sandal', 'beige', 'cream', 'khaki'],
    'wine': ['black', 'white', 'grey', 'gray', 'navy', 'sandal', 'beige', 'cream', 'khaki'],
    'green': ['white', 'black', 'grey', 'gray', 'sandal', 'beige', 'cream', 'khaki', 'navy'],
    'olive': ['white', 'black', 'grey', 'gray', 'sandal', 'beige', 'cream', 'khaki', 'navy'],
    'dark green': ['white', 'black', 'grey', 'gray', 'sandal', 'beige', 'cream', 'khaki'],
    'sandal': ['navy', 'black', 'white', 'grey', 'gray', 'maroon', 'wine', 'red', 'olive', 'green', 'dark green', 'blue'],
    'beige': ['navy', 'black', 'white', 'grey', 'gray', 'maroon', 'wine', 'red', 'olive', 'green', 'dark green', 'blue'],
    'cream': ['navy', 'black', 'white', 'grey', 'gray', 'maroon', 'wine', 'red', 'olive', 'green', 'dark green', 'blue'],
    'khaki': ['navy', 'black', 'white', 'grey', 'gray', 'maroon', 'wine', 'red', 'olive', 'green', 'dark green', 'blue'],
    'yellow': ['black', 'white', 'grey', 'gray', 'navy'],
    'pink': ['navy', 'grey', 'gray', 'black', 'white'],
    'purple': ['black', 'white', 'grey', 'gray', 'navy'],
    'lavender': ['black', 'white', 'grey', 'gray', 'navy'],
    'violet': ['black', 'white', 'grey', 'gray', 'navy'],
    'brown': ['white', 'black', 'grey', 'gray', 'navy', 'sandal', 'beige', 'cream']
};

const DARK_COLORS = ['black', 'navy', 'dark green', 'maroon', 'brown', 'olive', 'charcoal', 'dark grey', 'dark gray', 'dark blue', 'wine'];
const LIGHT_COLORS = ['white', 'cream', 'beige', 'light grey', 'light gray', 'sky blue', 'lavender', 'pink', 'yellow', 'mint', 'peach'];

const isDarkColor = (colorName) => {
    const c = (colorName || '').toLowerCase().trim();
    return DARK_COLORS.some(dc => c.includes(dc));
};

const isLightColor = (colorName) => {
    const c = (colorName || '').toLowerCase().trim();
    return LIGHT_COLORS.some(lc => c.includes(lc));
};

const getRecommendationScore = (addedProduct, candidate, products) => {
    let score = 0;

    const addedTag = getProductTag(addedProduct);
    const candidateTag = getProductTag(candidate);
    const targetTags = getTargetRecommendationTags(addedTag);

    // Style compatibility score
    const targetIdx = targetTags.indexOf(candidateTag);
    if (targetIdx === 0) {
        score += 15;
    } else if (targetIdx > 0) {
        score += 10;
    } else {
        const addedParent = getParentCategory(addedProduct.category);
        const candidateParent = getParentCategory(candidate.category);
        if (
            (addedParent.toLowerCase().includes('shirt') && (candidateParent.toLowerCase().includes('pant') || candidateParent.toLowerCase().includes('jeans') || candidateParent.toLowerCase().includes('shorts'))) ||
            ((addedParent.toLowerCase().includes('pant') || addedParent.toLowerCase().includes('jeans') || addedParent.toLowerCase().includes('shorts')) && candidateParent.toLowerCase().includes('shirt'))
        ) {
            score += 5;
        }
    }

    // Color compatibility score
    const c1 = (addedProduct.color || '').toLowerCase().trim();
    const c2 = (candidate.color || '').toLowerCase().trim();

    if (c1 && c2) {
        if (COLOR_MATCHES[c1] && COLOR_MATCHES[c1].some(c => c2.includes(c) || c.includes(c2))) {
            score += 10;
        } else if (COLOR_MATCHES[c2] && COLOR_MATCHES[c2].some(c => c1.includes(c) || c.includes(c1))) {
            score += 10;
        } else if (['white', 'black', 'grey', 'gray', 'sandal', 'beige', 'cream', 'khaki'].some(c => c1.includes(c) || c2.includes(c))) {
            score += 5;
        } else if (c1 === c2) {
            score += 2;
        }

        // Color contrast bonus: dark added product paired with a light candidate (or vice versa)
        if ((isDarkColor(c1) && isLightColor(c2)) || (isLightColor(c1) && isDarkColor(c2))) {
            score += 20;
        }
    }

    return score;
};

// Picks `pickCount` random items from the top `poolSize` of a score-sorted list, so repeat
// visits don't always surface the identical top candidates.
const pickRandomTopCandidates = (sortedCandidates, poolSize = 8, pickCount = 4) => {
    const pool = sortedCandidates.slice(0, poolSize);
    const shuffled = [...pool];
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled.slice(0, pickCount);
};

const getRecommendationsList = (addedProduct, allProducts, excludedIds = []) => {
    if (!addedProduct) return [];

    const isExcluded = (id) => excludedIds.some(eid => String(eid) === String(id));
    const hasValidImage = (p) => {
        const img = getProductImageUri(p, allProducts);
        return img && img.startsWith('http') && img !== 'null' && img !== 'undefined';
    };
    const hasValidPrice = (p) => p.price && String(p.price).trim() !== '' && !isNaN(parseFloat(String(p.price).replace(/[^\d.]/g, '')));

    const candidates = allProducts.filter(p => {
        if (p.id === addedProduct.id) return false;
        if (isExcluded(p.id)) return false;
        if (Number(p.stock) <= 0) return false;
        if (!hasValidPrice(p)) return false;
        if (!hasValidImage(p)) return false;

        const isAddedShirt = isShirtCategory(addedProduct.category, addedProduct.name);
        const isAddedTShirt = isTShirtCategory(addedProduct.category, addedProduct.name);

        const isCandPoloFit = isPoloFitPant(p);
        const isCandJeans = isJeans(p);
        const isCandCargo = isCargoTrackPant(p);
        const isCandTrouser = isTrouser(p);
        const isCandJogger = isJogger(p);

        if (isAddedShirt) {
            // Must be Polo Fit Pant or Jeans (Exclude Cargo Track Pant or Trouser)
            return isCandPoloFit || isCandJeans;
        }

        if (isAddedTShirt) {
            const candCatLower = (p.category || '').toLowerCase();
            const candNameLower = (p.name || '').toLowerCase();
            const isCandTrackPant = candCatLower.includes('track') || candNameLower.includes('track') || candCatLower.includes('trach') || candNameLower.includes('trach');
            const isCandCargoPant = candCatLower.includes('cargo') || candNameLower.includes('cargo');
            return isCandCargo || isCandTrouser || isCandJogger || isCandTrackPant || isCandCargoPant;
        }

        // For other added products (e.g. Pants/Jeans/Cargos/Trousers/Joggers recommending Tops):
        const isAddedPoloFit = isPoloFitPant(addedProduct);
        const isAddedJeans = isJeans(addedProduct);
        if (isAddedPoloFit || isAddedJeans) {
            return isShirtCategory(p.category, p.name);
        }

        const isAddedCargo = isCargoTrackPant(addedProduct);
        const isAddedTrouser = isTrouser(addedProduct);
        const isAddedJogger = isJogger(addedProduct);
        const addedCatLower = (addedProduct.category || '').toLowerCase();
        const addedNameLower = (addedProduct.name || '').toLowerCase();
        const isAddedTrackPant = addedCatLower.includes('track') || addedNameLower.includes('track') || addedCatLower.includes('trach') || addedNameLower.includes('trach');
        const isAddedCargoPant = addedCatLower.includes('cargo') || addedNameLower.includes('cargo');
        if (isAddedCargo || isAddedTrouser || isAddedJogger || isAddedTrackPant || isAddedCargoPant) {
            return isTShirtCategory(p.category, p.name);
        }

        // Default category swap fallback
        const addedParent = getParentCategory(addedProduct.category).toLowerCase();
        const candParent = getParentCategory(p.category).toLowerCase();
        const isAddedTop = addedParent.includes('shirt') || addedParent.includes('tshirt') || addedParent.includes('t-day') || addedParent.includes('t-shirt') || addedParent.includes('jersey') || addedParent.includes('polo');
        const isCandTop = candParent.includes('shirt') || candParent.includes('tshirt') || candParent.includes('t-day') || candParent.includes('t-shirt') || candParent.includes('jersey') || candParent.includes('polo');

        if (isAddedTop && !isCandTop) return true;
        if (!isAddedTop && isCandTop) return true;

        return false;
    });

    // Score and sort candidates
    return candidates
        .map(p => ({ product: p, score: getRecommendationScore(addedProduct, p, allProducts) }))
        .sort((a, b) => b.score - a.score)
        .map(item => item.product);
};

async function prepareRecommendationResponse(session, productsPool) {
    const idx = session.recommendationIndex || 0;
    const pool = session.recommendationPool || [];

    if (idx + 1 >= pool.length) {
        session.state = "AWAITING_MORE_ITEMS";
        return {
            sendButtons: {
                body: "Would you like to continue shopping?",
                buttons: [
                    { id: 'yes', title: '🛍️ YES' },
                    { id: 'no_checkout', title: '🛒 NO - Checkout' }
                ]
            },
            sendImages: []
        };
    }

    const id1 = pool[idx];
    const id2 = pool[idx + 1];

    const p1 = productsPool.find(p => p.id === id1);
    const p2 = productsPool.find(p => p.id === id2);

    if (!p1 || !p2) {
        session.state = "AWAITING_MORE_ITEMS";
        return { replyText: "Would you like to continue shopping? 😊", sendImages: [] };
    }

    const startNum = idx + 1;
    const collageUrl = await createRecommendationCollage(p1, p2, startNum, productsPool);

    const addedProduct = productsPool.find(p => p.id === session.originalProductId) || { name: 'selected product' };
    const addedName = `${addedProduct.color ? addedProduct.color + ' ' : ''}${addedProduct.name}`;

    let replyText = `🔥 *Best Matches For Your Selected Product: ${addedName}*\n\n`;
    replyText += `${startNum}. ${getShortProductName(p1)} - ₹${p1.price}\n`;
    replyText += `${startNum + 1}. ${getShortProductName(p2)} - ₹${p2.price}\n\n`;
    replyText += `Reply *${startNum}* or *${startNum + 1}*\n`;

    const buttons = [];
    if (idx + 3 <= pool.length) {
        replyText += `Or type *SHOW MORE* for other options.`;
        buttons.push({ id: 'show_more_recs', title: '👉 SHOW MORE' });
    }

    const response = {
        replyText,
        sendImages: collageUrl ? [{ url: collageUrl, caption: `Matches for ${addedName}` }] : [],
        listContext: {
            type: 'recommendations',
            pool: pool,
            currentPage: Math.floor(idx / 2),
            originalProductId: session.originalProductId
        }
    };

    if (buttons.length > 0) {
        response.sendButtons = {
            body: `Options:`,
            buttons
        };
    }

    return response;
}

// Formats a recommendation message with interactive choice options
const getRecommendationMessage = (addedProduct, recommendedProduct, currentParent) => {
    const addedName = `${addedProduct.color ? addedProduct.color + ' ' : ''}${addedProduct.name}`;
    const recName = `${recommendedProduct.color ? recommendedProduct.color + ' ' : ''}${recommendedProduct.name}`;
    const isShirtAdded = currentParent.toLowerCase().includes('shirt');
    const matchMsg = isShirtAdded
        ? `Complete the look! *${addedName}* pairs perfectly with *${recName}*. 🔥`
        : `Complete the look! *${addedName}* pairs perfectly with *${recName}*. 🔥`;

    const sizeList = (Array.isArray(recommendedProduct.sizes)
        ? recommendedProduct.sizes
        : String(recommendedProduct.sizes).split(',').map(s => s.trim())
    ).filter(Boolean);
    const sizesText = sizeList.map(s => s.toUpperCase()).join(' ');

    return `${matchMsg}\n\n` +
        `💰 ₹${recommendedProduct.price}\n` +
        `📦 Stock: ${recommendedProduct.stock} pcs\n\n` +
        `📐 Available Sizes:\n` +
        `${sizesText}\n\n` +
        `Choose:\n\n` +
        `1️⃣ Select Size\n` +
        `2️⃣ Show Another Match\n` +
        `3️⃣ Skip`;
};

const hasTShirtIndicator = (str) => {
    if (!str) return false;
    return /\bt[-_ ]?shirts?\b/i.test(str) || str.startsWith('t shirt') || str.startsWith('t-shirt') || str.startsWith('tshirt') || str.includes('t-shirt') || str.includes('tshirt') || str.includes(' t shirt');
};

const isShirtCategory = (cat, name = '') => {
    const parent = getParentCategory(cat);
    if (parent === 'Shirts') return true;
    const catLower = (cat || '').toLowerCase();
    const nameLower = (name || '').toLowerCase();
    return (catLower.includes('shirt') || nameLower.includes('shirt')) &&
        !hasTShirtIndicator(catLower) && !hasTShirtIndicator(nameLower);
};

const isTShirtCategory = (cat, name = '') => {
    const parent = getParentCategory(cat);
    if (parent === 'T-Shirts') return true;
    const catLower = (cat || '').toLowerCase();
    const nameLower = (name || '').toLowerCase();
    return hasTShirtIndicator(catLower) || hasTShirtIndicator(nameLower);
};

const isPantOrJeansCategory = (cat, name = '') => {
    const parent = getParentCategory(cat);
    if (parent === 'Pants' || parent === 'Jeans') return true;
    const catLower = (cat || '').toLowerCase();
    const nameLower = (name || '').toLowerCase();
    return catLower.includes('pant') || catLower.includes('phant') || catLower.includes('jeans') ||
        nameLower.includes('pant') || nameLower.includes('phant') || nameLower.includes('jeans') ||
        nameLower.includes('polofit');
};

const isPoloFitPant = (p) => {
    const nameLower = (p.name || '').toLowerCase();
    const catLower = (p.category || '').toLowerCase();
    const matchesPolo = nameLower.includes('polo fit') || nameLower.includes('polofit') || catLower.includes('polo fit') || catLower.includes('polofit');
    const matchesPant = nameLower.includes('pant') || nameLower.includes('pants') || nameLower.includes('polofit') || catLower.includes('pant') || catLower.includes('pants') || getParentCategory(p.category) === 'Pants';
    return matchesPolo && matchesPant;
};

const isJeans = (p) => {
    const nameLower = (p.name || '').toLowerCase();
    const catLower = (p.category || '').toLowerCase();
    return nameLower.includes('jeans') || nameLower.includes('jean') || catLower.includes('jeans') || catLower.includes('jean') || getParentCategory(p.category) === 'Jeans';
};

const isCargoTrackPant = (p) => {
    const nameLower = (p.name || '').toLowerCase();
    const catLower = (p.category || '').toLowerCase();
    return nameLower.includes('cargo track') || catLower.includes('cargo track') ||
        (nameLower.includes('cargo') && nameLower.includes('track')) ||
        (catLower.includes('cargo') && catLower.includes('track'));
};

const isTrouser = (p) => {
    const nameLower = (p.name || '').toLowerCase();
    const catLower = (p.category || '').toLowerCase();
    return nameLower.includes('trouser') || catLower.includes('trouser');
};

const isJogger = (p) => {
    const nameLower = (p.name || '').toLowerCase();
    const catLower = (p.category || '').toLowerCase();
    return nameLower.includes('jogger') || catLower.includes('jogger');
};

export const getParentCategory = (categoryName) => {
    if (!categoryName) return 'General';
    const catLower = categoryName.toLowerCase().trim();

    // T-Shirts & Hoodies checked first
    if (
        /\bt\s*[-_ ]\s*shirts?\b/i.test(catLower) ||
        /\bt[-_ ]?shirts?\b/i.test(catLower) ||
        catLower.startsWith('t shirt') ||
        catLower.startsWith('t-shirt') ||
        catLower.startsWith('tshirt') ||
        catLower.includes('hood') ||
        ['t-shirt', 'tshirt', ' t shirt', 'round neck', 'polo t', 'high neck', 'hoody', 'hoodie'].some(kw => catLower.includes(kw))
    ) {
        return 'T-Shirts';
    }
    // Shorts checked before Pants
    if (catLower.includes('shorts') || catLower.includes('short') || catLower.includes('bermuda') || catLower.includes('barmuda')) {
        return 'Shorts';
    }
    // Track pants checked before general Pants
    if (catLower.includes('track') || catLower.includes('jogger') || catLower.includes('popcorn track')) {
        return 'Track Pants';
    }
    if (['pant', 'phant', 'jeans', 'trouser', 'cargo', 'lycra', 'laycra', 'bootcut'].some(kw => catLower.includes(kw))) {
        return 'Pants';
    }
    if (['shirt', 'linen', 'lenin', 'chava', 'printed', 'stripes', 'cotton shirt'].some(kw => catLower.includes(kw))) {
        return 'Shirts';
    }
    if (catLower.includes('new arrival')) {
        return 'New Arrivals';
    }
    return categoryName;
};

// Dynamically get emoji based on parent category
const getCategoryEmoji = (parentCategory) => {
    const name = (parentCategory || '').toLowerCase();
    if (name.includes('new arrival')) return '🆕';
    if (name.includes('hood')) return '🧥';
    if (name.includes('t-shirt') || name.includes('tshirt')) return '👕';
    if (name.includes('shirt')) return '👔';
    if (name.includes('track')) return '🏃';
    if (name.includes('pant') || name.includes('phant') || name.includes('jeans')) return '👖';
    if (name.includes('shorts')) return '🩳';
    if (name.includes('saree') || name.includes('frock') || name.includes('suit') || name.includes('kurti')) return '👗';
    return '🛍️';
};

// Generic/umbrella WooCommerce category tags that should never be treated as a product's "real"
// category. Mirrors GENERIC_CATEGORIES in api/products.js (used by getPrimaryCategory when
// collapsing a product's full categories array into the singular category field at sync time)
// plus "New Arrival" — which getPrimaryCategory does NOT skip, so a product tagged both
// "New Arrival" and a real category (e.g. "POLO FIT PANT") can end up with category="New Arrival",
// silently losing its real category for any code that only looks at the singular field.
const GENERIC_CATEGORY_TAGS = ['men', 'menu', 'general', 'uncategorized', 'new arrival', 'new arrivals'];

// Returns the most specific real category for a product by checking its full categories array
// (falling back to the singular category field if categories is absent) and skipping generic
// umbrella tags — use this instead of product.category directly wherever the result feeds into
// classification logic (e.g. getParentCategory), since product.category can itself be a generic
// tag chosen as "primary" even when a real, more specific category is also present.
const getEffectiveCategory = (product) => {
    const cats = Array.isArray(product.categories) && product.categories.length > 0
        ? product.categories
        : [product.category];
    const specific = cats.find(c => c && !GENERIC_CATEGORY_TAGS.includes(c.toLowerCase().trim()));
    return specific || product.category || 'General';
};

// A product can carry multiple WooCommerce categories (e.g. ["New Arrival", "Polo Fit Pant"]),
// but only one of them is collapsed into the singular p.category field at sync time
// (see getPrimaryCategory in api/products.js). Matching subcategory selection against
// p.category alone silently drops products whose chosen subcategory wasn't picked as
// "primary" — checking the full categories array (case/whitespace-insensitive) catches all of them.
const productMatchesSubCategory = (p, subCategory) => {
    const target = (subCategory || '').toLowerCase().trim();
    const targetNorm = target.endsWith('s') ? target.slice(0, -1) : target;
    const cats = Array.isArray(p.categories) && p.categories.length > 0
        ? p.categories
        : [p.category];
    return cats.some(c => {
        const cLower = (c || '').toLowerCase().trim();
        const cNorm = cLower.endsWith('s') ? cLower.slice(0, -1) : cLower;
        return cLower === target || cNorm === targetNorm;
    });
};

// Helper to calculate active category counts
export const getCategoryCounts = (products) => {
    const categoryCounts = {};
    products.forEach(p => {
        if (Number(p.stock) > 0) {
            const cats = Array.isArray(p.categories) && p.categories.length > 0
                ? p.categories
                : [p.category];
            const seenParents = new Set();
            cats.forEach(c => {
                const parent = getParentCategory(c);
                if (!seenParents.has(parent)) {
                    seenParents.add(parent);
                    categoryCounts[parent] = (categoryCounts[parent] || 0) + 1;
                }
            });
        }
    });
    return categoryCounts;
};

// Helper to sort parent categories
export const getSortedParents = (categoryCounts) => {
    const parents = Object.keys(categoryCounts).filter(cat => categoryCounts[cat] > 0 && cat !== 'General');
    parents.sort((a, b) => {
        const order = { 'New Arrivals': 1, 'Shirts': 2, 'T-Shirts': 3, 'Pants': 4, 'Track Pants': 5, 'Shorts': 6 };
        const orderA = order[a] || 99;
        const orderB = order[b] || 99;
        if (orderA !== orderB) return orderA - orderB;
        return a.localeCompare(b);
    });
    return parents;
};

// Fixed group sort order used by getAllSubCategoriesList below (and by the per-parent
// subcategory browsing list) — anything whose getParentCategory() isn't one of these
// (e.g. New Arrivals leftovers) sorts last.
const SUBCATEGORY_GROUP_ORDER = ['Shirts', 'T-Shirts', 'Pants', 'Track Pants', 'Shorts'];

// Helper to compute the full flat list of WooCommerce subcategory names (in-stock only),
// excluding "New Arrival(s)" entirely and pre-sorted into the fixed group display order
// so this is the single source of truth for both the rendered menu and the numeric lookup.
export const getAllSubCategoriesList = (products) => {
    const counts = {};
    products.forEach(p => {
        if (Number(p.stock) > 0) {
            const sub = p.category || 'General';
            if (sub === 'General') return;
            counts[sub] = (counts[sub] || 0) + 1;
        }
    });
    const subs = Object.keys(counts).filter(sub => {
        if (counts[sub] <= 0) return false;
        const subLower = sub.toLowerCase().trim();
        if (subLower === 'men') return false;
        if (subLower === 'new arrival' || subLower === 'new arrivals') return false;
        return true;
    });
    subs.sort((a, b) => {
        const groupA = SUBCATEGORY_GROUP_ORDER.indexOf(getParentCategory(a));
        const groupB = SUBCATEGORY_GROUP_ORDER.indexOf(getParentCategory(b));
        const orderA = groupA === -1 ? SUBCATEGORY_GROUP_ORDER.length : groupA;
        const orderB = groupB === -1 ? SUBCATEGORY_GROUP_ORDER.length : groupB;
        if (orderA !== orderB) return orderA - orderB;
        return a.localeCompare(b);
    });
    return subs;
};

// Single entry point for "show category selection" outside the main greeting menu — replaces
// the old flat list of every subcategory across every parent category with the short 7-item
// TOP_CATEGORY_MENU_TEXT quick-pick (cart cleared, cancel flows, Shop Now, welcome-back, etc.).
// Selecting a number here routes straight into the Scenario A "Yes, available" reply
// (buildCategoryAvailableReply) for a sample product in that category — see the
// AWAITING_TOP_CATEGORY_SELECTION handler below — instead of a follow-up numbered subcategory list.
function goToTopCategoryMenu(session, products, bodyPrefix) {
    session.subCategories = null;
    session.selectedParentCategory = null;
    session.state = "AWAITING_TOP_CATEGORY_SELECTION";
    return {
        replyText: bodyPrefix !== undefined ? `${bodyPrefix}\n\n${TOP_CATEGORY_MENU_TEXT}` : TOP_CATEGORY_MENU_TEXT,
        sendImages: []
    };
}

// Resolves a 1-based index against the full flat subcategory menu (the same array used for the
// main "Select a Category" menu) and transitions the session into that subcategory's product
// flow. Used as a fallback when a number typed inside an unrelated product list doesn't match
// any product there but does match a category number — so the customer jumps straight into that
// category instead of seeing a confusing "invalid product number" error.
// Returns undefined if idx isn't a valid category index (caller should fall through to its own
// invalid-selection message); otherwise returns the response to send.
async function enterSubCategoryByIndex(session, products, idx, allSubs) {
    if (!(idx >= 0 && idx < allSubs.length)) return undefined;
    const selectedSub = allSubs[idx];
    const matched = products.filter(p => Number(p.stock) > 0 && productMatchesSubCategory(p, selectedSub));

    if (matched.length === 0) {
        return buildGuidedFallbackReply(session);
    }

    session.selectedSubCategory = selectedSub;
    session.selectedParentCategory = getParentCategory(selectedSub);
    session.searchProducts = matched;

    // Every subcategory — regardless of how many products match — goes through the same
    // collage + "Shop [Category]" CTA flow (website redirect). A single-match shortcut into
    // the old size/qty/cart flow used to live here; removed so category browsing never
    // re-enters that dormant flow (see prepareProductsPageResponse's ctaOptions branch).
    session.state = "AWAITING_SUBCATEGORY_SELECTION";
    const emoji = getCategoryEmoji(session.selectedParentCategory || '');
    const capSub = selectedSub.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
    return await prepareProductsPageResponse(session, products, `${emoji} ${capSub}`, { subCategoryDisplayName: capSub });
}

// =============================
// Per-product size/qty selection (pendingSelections)
// =============================
// Each product being sized/qty'd is tracked independently in session.pendingSelections, keyed by
// product ID, instead of a single shared "current product" pointer. This means a customer can
// start configuring product A, then — before finishing it — select a different product B (e.g.
// by tapping an older "Select Product" list still visible in the chat), configure B, and come
// back to finish A, with no risk of B's flow inheriting or overwriting A's size/qty. Size and qty
// button/list replies embed the product ID directly (size_<id>_<value>, qty_<id>_<value>) so they
// route to the correct entry unambiguously, regardless of whatever session.state currently says.
// session.orderingQueue still holds products that were selected together but haven't been shown
// a size prompt yet — it's consumed one at a time as earlier entries in pendingSelections finish.

// session.pendingOrder is a plain array of product-ID strings in touch order (most-recently-
// touched at the end). This exists because pendingSelections is keyed by product ID, and product
// IDs are large-but-not-huge integers — JS engines enumerate integer-like string object keys in
// ASCENDING NUMERIC order regardless of insertion order (Object.keys/values on {"2751":a,"2716":b}
// returns ["2716","2751"], not insertion order), so Object.values() cannot be used to track
// recency here. markPendingTouched must be called whenever an entry is created or interacted with.
function markPendingTouched(session, pid) {
    session.pendingOrder = (session.pendingOrder || []).filter(id => id !== pid);
    session.pendingOrder.push(pid);
}

// Looks up the most recently touched pendingSelections entry still waiting on `step`
// ('AWAITING_PRODUCT_SIZE' or 'AWAITING_PRODUCT_QTY'). Used for rendering a "continue where you
// left off" prompt for a given step (e.g. from getStatePrompt's indirect callers) — NOT for
// resolving fresh typed replies, since recency alone can't tell a size reply from a qty reply
// when two products are pending in different steps (see resolveTypedPendingEntry below).
function getMostRecentPending(session, step) {
    const order = session.pendingOrder || [];
    for (let i = order.length - 1; i >= 0; i--) {
        const entry = session.pendingSelections[order[i]];
        if (entry && entry.step === step) return entry;
    }
    return null;
}

// Picks which pending entry a plain typed reply (no product ID) most likely targets. Recency
// alone isn't enough here: if product A is awaiting qty and product B (selected afterwards) is
// still awaiting size, typing "XL" must resolve to B even though A was touched more recently — "XL"
// only makes sense as a size. So this prefers whichever pending entry's current step the text
// actually looks valid for (a real size for a size-step entry, a parseable 1-99 number for a
// qty-step entry), breaking ties by recency, and only falls back to pure recency when the text
// doesn't cleanly validate against any pending entry (so the resulting error at least reflects
// whichever product the customer was last interacting with).
function resolveTypedPendingEntry(session, text) {
    const order = session.pendingOrder || [];
    const normalizedInput = normalizeSize(text);

    for (let i = order.length - 1; i >= 0; i--) {
        const entry = session.pendingSelections[order[i]];
        if (!entry || entry.step !== 'AWAITING_PRODUCT_SIZE') continue;
        const sizeList = (Array.isArray(entry.product.sizes)
            ? entry.product.sizes
            : String(entry.product.sizes).split(',').map(s => s.trim())
        ).filter(Boolean);
        if (sizeList.some(s => normalizeSize(s) === normalizedInput)) return entry;
    }

    const typedQty = parseInt(text, 10);
    if (!isNaN(typedQty) && typedQty > 0 && typedQty < 100) {
        for (let i = order.length - 1; i >= 0; i--) {
            const entry = session.pendingSelections[order[i]];
            if (entry && entry.step === 'AWAITING_PRODUCT_QTY') return entry;
        }
    }

    for (let i = order.length - 1; i >= 0; i--) {
        const entry = session.pendingSelections[order[i]];
        if (entry) return entry;
    }
    return null;
}

async function renderSizePrompt(entry, collageBatch, products) {
    const product = entry.product;
    const pid = String(product.id);
    const sizeList = (Array.isArray(product.sizes)
        ? product.sizes
        : String(product.sizes).split(',').map(s => s.trim())
    ).filter(Boolean);

    const body = `📐 *${product.name}*\n\nPlease select your size:`;

    let sendImages = [];
    if (collageBatch && collageBatch.length > 1) {
        const collageUrl = await createPromoCollage(collageBatch, products);
        if (collageUrl) sendImages = [{ url: collageUrl, caption: "Selected items" }];
    } else {
        const imgUri = getProductImageUri(product, products);
        if (imgUri) sendImages = [{ url: imgUri, caption: product.name }];
    }

    if (sizeList.length <= 3) {
        return {
            sendButtons: {
                body,
                buttons: sizeList.map(s => ({ id: `size_${pid}_${s.toUpperCase()}`, title: s.toUpperCase() }))
            },
            sendImages
        };
    }
    const sections = [
        {
            title: "Available Sizes",
            rows: sizeList.map(s => ({
                id: `size_${pid}_${s.toUpperCase()}`,
                title: s.toUpperCase(),
                description: `Select size ${s.toUpperCase()}`
            }))
        }
    ];
    return {
        sendList: { body, buttonText: "Choose Size", sections },
        sendImages
    };
}

function renderQtyPrompt(entry) {
    const product = entry.product;
    const pid = String(product.id);
    const size = entry.size || 'N/A';
    const body = `📐 *${product.name}*\nSelected Size: *${size}*\n\nPlease select the quantity you want to purchase:`;
    const sections = [
        {
            title: "Select Quantity",
            rows: Array.from({ length: 10 }, (_, i) => ({
                id: `qty_${pid}_${i + 1}`,
                title: String(i + 1),
                description: `Qty: ${i + 1}`
            }))
        }
    ];
    return {
        sendList: { body, buttonText: "Choose Qty", sections },
        sendImages: []
    };
}

// Adds newly selected products to the ordering flow and prompts for the first one's size (with a
// collage if more than one was selected together, matching the old "select 2+ products at once"
// UX). Any product already mid-flow in pendingSelections is left untouched.
async function enqueueProductsForOrdering(session, products, newProducts) {
    session.orderingQueue = session.orderingQueue || [];
    session.pendingSelections = session.pendingSelections || {};
    session.fromCrossSell = false;
    session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
    session.cartCrossSellShown = false;

    if (newProducts.length === 0) return promptNextQueuedProduct(session, products);

    const [first, ...rest] = newProducts;
    session.orderingQueue.push(...rest);

    const pid = String(first.id);
    if (session.pendingSelections[pid]) {
        // Already mid-flow for this exact product — don't restart it, just continue normally.
        markPendingTouched(session, pid);
        return promptNextQueuedProduct(session, products);
    }
    session.pendingSelections[pid] = { product: first, size: null, qty: null, step: 'AWAITING_PRODUCT_SIZE' };
    markPendingTouched(session, pid);
    session.state = "AWAITING_PRODUCT_SIZE";
    return await renderSizePrompt(session.pendingSelections[pid], newProducts.length > 1 ? newProducts : null, products);
}

// Pops the next not-yet-started product off the queue and shows its size prompt. Returns null if
// the queue is empty — callers decide what "nothing left to prompt" means in their context.
async function promptNextQueuedProduct(session, products) {
    session.orderingQueue = session.orderingQueue || [];
    session.pendingSelections = session.pendingSelections || {};

    while (session.orderingQueue.length > 0) {
        const product = session.orderingQueue.shift();
        const pid = String(product.id);
        if (session.pendingSelections[pid]) continue; // already in progress — don't duplicate
        session.pendingSelections[pid] = { product, size: null, qty: null, step: 'AWAITING_PRODUCT_SIZE' };
        markPendingTouched(session, pid);
        session.state = "AWAITING_PRODUCT_SIZE";
        return await renderSizePrompt(session.pendingSelections[pid], null, products);
    }
    return null;
}

// Validates a size reply against `entry`'s product and, on success, advances that entry to the qty
// step. Shared by the button-reply path (product ID known from the payload) and the typed-text
// fallback path (product ID inferred as the most recently prompted pending entry).
// session.state is kept in sync with entry.step — the typed-text fallback (which has no product ID
// of its own) relies on session.state to decide whether to look for an AWAITING_PRODUCT_SIZE or
// AWAITING_PRODUCT_QTY entry, so it must reflect whichever entry was most recently touched. This
// entry is also marked touched in pendingOrder, since a button reply can target an entry that
// isn't the most-recently-created one (e.g. going back to size an earlier product after a later
// one), and a subsequent plain-typed reply must still resolve to whichever one was just acted on.
function applySizeSelection(session, entry, sizeInput) {
    const product = entry.product;
    markPendingTouched(session, String(product.id));
    const normalizedInput = normalizeSize(sizeInput);
    const sizeList = (Array.isArray(product.sizes)
        ? product.sizes
        : String(product.sizes).split(',').map(s => s.trim())
    ).filter(Boolean);
    const matchedSize = sizeList.find(s => normalizeSize(s) === normalizedInput);

    if (!matchedSize) {
        const rawSizes = sizeList.map(s => s.toUpperCase());
        const sizeButtonsOrList = sizeList.length <= 3 ? `Choose from: ${rawSizes.join(', ')}` : `Please select a size from the options below.`;
        session.state = entry.step;
        return {
            replyText: `❌ That size isn't available right now.\n\nAvailable sizes for ${product.name}:\n${rawSizes.join(', ')}\n\n${sizeButtonsOrList}`,
            sendImages: []
        };
    }

    entry.size = matchedSize.toUpperCase();
    entry.step = 'AWAITING_PRODUCT_QTY';
    session.state = entry.step;
    return renderQtyPrompt(entry);
}

// Validates a qty reply (already known to be a valid 1-99 integer) against `entry`, finalizes it
// straight into the cart, and either prompts the next queued product's size or — once nothing is
// left pending — runs the same post-add-to-cart / cross-sell flow the old single-queue code did.
async function applyQtySelection(session, products, entry, qty) {
    const product = entry.product;
    session.cart = session.cart || [];
    session.cart.push({
        id: product.id,
        name: product.name,
        product: product.name,
        size: entry.size || 'M',
        qty,
        price: Number(product.price),
        color: product.color || ''
    });
    const pid = String(product.id);
    delete session.pendingSelections[pid];
    session.pendingOrder = (session.pendingOrder || []).filter(id => id !== pid);

    const nextPrompt = await promptNextQueuedProduct(session, products);
    if (nextPrompt) return nextPrompt;

    if (session.pendingOrder.length > 0) {
        // Other product(s) are still mid-flow (e.g. an interleaved selection) — they already have
        // their own live prompt to answer, so just acknowledge this one rather than re-prompting.
        // Sync session.state to the last-remaining (most recently touched) entry so a plain typed
        // reply (no product ID) still resolves to the right one via getMostRecentPending.
        const lastPid = session.pendingOrder[session.pendingOrder.length - 1];
        session.state = session.pendingSelections[lastPid].step;
        const addedName = `${product.color ? product.color + ' ' : ''}${product.name}`;
        return { replyText: `✅ *${addedName}* (${entry.size}) x${qty} added to cart.`, sendImages: [] };
    }

    // Check if this addition came from a cross-sell suggestion
    if (session.fromCrossSell) {
        session.fromCrossSell = false;
        return await showCartSummaryWithCrossSell(session, products);
    }

    // Otherwise, normal post add-to-cart flow: check for matching deals using existing cross-sell logic
    if (!session.crossSellShown) {
        const uniqueProducts = [...new Map(products.map(p => [p.id, p])).values()];
        const excludedIds = session.cart.map(item => item.id);
        const offer = getCrossSellOffer(product, uniqueProducts, excludedIds);
        const candidates = offer?.candidates || [];

        if (candidates.length > 0) {
            let promoCategory = offer?.promoCategory || 'Pants';
            session.promoCategory = promoCategory;

            const sortedCandidates = candidates
                .map(p => ({ product: p, score: getRecommendationScore(product, p, uniqueProducts) }))
                .sort((a, b) => b.score - a.score)
                .map(item => item.product);

            let promoCandidates = pickRandomTopCandidates(sortedCandidates);

            if (new Set(promoCandidates.map(p => p.id)).size !== promoCandidates.length) {
                const uniquePromoCandidates = [];
                const seenIds = new Set();
                for (const p of promoCandidates) {
                    if (!seenIds.has(p.id)) {
                        seenIds.add(p.id);
                        uniquePromoCandidates.push(p);
                    }
                }
                promoCandidates = uniquePromoCandidates;
            }

            let collageUrl = null;
            if (promoCandidates.length > 1) {
                collageUrl = await createPromoCollage(promoCandidates, uniqueProducts);
            } else if (promoCandidates.length === 1) {
                collageUrl = getProductImageUri(promoCandidates[0], uniqueProducts);
            }

            session.subCategories = null;
            session.selectedParentCategory = null;
            session.state = "AWAITING_TOP_CATEGORY_SELECTION";
            session.pendingProduct = null;
            session.isRecommendation = false;
            session.crossSellShown = true;
            session.cartCrossSellShown = true;

            const addedName = `${product.color ? product.color + ' ' : ''}${product.name}`;

            let promoEmoji = '🛍️';
            if (promoCategory === 'Shirts') promoEmoji = '👕';
            if (promoCategory === 'Pants' || promoCategory === 'Jeans') promoEmoji = '👖';
            if (promoCategory === 'T-Shirts') promoEmoji = '👕';
            if (promoCategory === 'Shorts') promoEmoji = '🩳';

            const promoKeyword = promoCategory.toUpperCase();

            let bodyText = `✅ *${addedName}* added to cart.\n\n`;
            bodyText += `🔥 Special Offer!\n`;
            bodyText += `Matching Collection Available`;

            return {
                sendButtons: {
                    body: bodyText,
                    buttons: [
                        { id: promoKeyword, title: `${promoEmoji} VIEW ${promoKeyword}` },
                        { id: 'CHECKOUT', title: '🛒 CHECKOUT' }
                    ]
                },
                sendImages: collageUrl ? [{ url: collageUrl, caption: `${promoCategory} trending collection` }] : [],
                cart: session.cart
            };
        }
    }

    session.state = "AWAITING_POST_ADD_TO_CART_DECISION";
    return await getStatePrompt(session, products);
}

// Routes a size_<id>_<value> button/list reply directly to its pendingSelections entry,
// independent of session.state. Returns null if productId isn't a recognized pending entry (e.g.
// a stale button from a long-finished flow), so the caller falls through to normal routing.
function handleSizeReply(session, productId, sizeValue) {
    session.pendingSelections = session.pendingSelections || {};
    const entry = session.pendingSelections[productId];
    if (!entry) return null;
    return applySizeSelection(session, entry, sizeValue);
}

// Routes a qty_<id>_<value> button/list reply directly to its pendingSelections entry,
// independent of session.state. Returns null if productId isn't a recognized pending entry.
async function handleQtyReply(session, products, productId, qty) {
    session.pendingSelections = session.pendingSelections || {};
    const entry = session.pendingSelections[productId];
    if (!entry) return null;
    return await applyQtySelection(session, products, entry, qty);
}

// True when the session is sitting at the top-level category menu — either the new 7-item quick
// menu (AWAITING_TOP_CATEGORY_SELECTION) or the idle/default AWAITING_SUBCATEGORY_SELECTION state
// with no parent chosen yet (a fresh/reset session defaults to the latter — see getSession).
const isAtTopLevelMenu = (session) => session.state === "AWAITING_TOP_CATEGORY_SELECTION" ||
    (session.state === "AWAITING_SUBCATEGORY_SELECTION" && !session.selectedParentCategory);

// True when the customer is just browsing a category/product list (subcategory menu or product
// list) rather than mid-way through a required multi-step input like checkout. Unlike
// isAtTopLevelMenu, this is also true once a parent category is selected (e.g. browsing "Shirts"
// subcategories or viewing a product list) — there's no specific data the customer still owes the
// bot, so an FAQ answer doesn't need to drag the whole category/product menu back into the reply.
const isPassivelyBrowsing = (session) => session.state === "AWAITING_SUBCATEGORY_SELECTION" ||
    session.state === "AWAITING_MODEL_SELECTION" || session.state === "AWAITING_TOP_CATEGORY_SELECTION";

const isFormalPantProduct = (p) => {
    const nameLower = (p?.name || '').toLowerCase();
    const catLower = (p?.category || '').toLowerCase();
    return nameLower.includes('formal pant') || catLower.includes('formal pant') || isTrouser(p);
};

const isCottonPantProduct = (p) => {
    const nameLower = (p?.name || '').toLowerCase();
    const catLower = (p?.category || '').toLowerCase();
    return nameLower.includes('cotton pant') || catLower.includes('cotton pant') || nameLower.includes('chinos') || catLower.includes('chinos');
};

const isBottomWearProduct = (p) => {
    return isPantOrJeansCategory(p?.category, p?.name) || isPoloFitPant(p) || isJeans(p) || isFormalPantProduct(p) || isCottonPantProduct(p) || isCargoTrackPant(p) || isTrouser(p) || isJogger(p);
};

function getCrossSellOffer(addedProduct, allProducts, excludedIds = []) {
    if (!addedProduct) return null;

    // getEffectiveCategory (not addedProduct.category directly) — addedProduct.category can be a
    // generic umbrella tag like "New Arrival" chosen as "primary" at sync time even when the
    // product also carries a real category (e.g. "POLO FIT PANT") in its full categories array.
    // Using the raw singular field here previously made such products fall through every branch
    // below into the default "Pants" bucket regardless of what they actually were.
    const effectiveCategory = getEffectiveCategory(addedProduct);
    console.log('[getCrossSellOffer] addedProduct.name=', addedProduct.name, '| addedProduct.category=', addedProduct.category, '| effectiveCategory=', effectiveCategory, '| getParentCategory=', getParentCategory(effectiveCategory));

    const hasValidImage = (p) => {
        const img = getProductImageUri(p, allProducts);
        return img && img.startsWith('http') && img !== 'null' && img !== 'undefined';
    };
    const hasValidPrice = (p) => p.price && String(p.price).trim() !== '' && !isNaN(parseFloat(String(p.price).replace(/[^\d.]/g, '')));
    const isExcluded = (id) => excludedIds.some(eid => String(eid) === String(id));

    let offerLabel = 'Matching Styles';
    let promoCategory = getParentCategory(effectiveCategory);
    let matcher = () => false;

    // Classification is driven entirely by getParentCategory(effectiveCategory) — the single
    // source of truth already used for category browsing/sorting — instead of re-deriving it through
    // several separate keyword-matching helpers (isPlainShirtProduct, isCasualShirtProduct, etc.) that
    // each had their own keyword list and could individually develop gaps for new subcategory names.
    const addedParent = getParentCategory(effectiveCategory);

    if (addedParent === 'T-Shirts') {
        offerLabel = 'Matching Track Pants & Cargo Pants';
        promoCategory = 'Pants';
        matcher = (candidate) => {
            const catLower = (candidate.category || '').toLowerCase();
            const nameLower = (candidate.name || '').toLowerCase();
            const isTrackPant = catLower.includes('track') || nameLower.includes('track') || catLower.includes('trach') || nameLower.includes('trach');
            const isCargoPant = catLower.includes('cargo') || nameLower.includes('cargo');
            return isTrackPant || isCargoPant || isTrouser(candidate) || isJogger(candidate);
        };
    } else if (addedParent === 'Pants') {
        // Track/cargo pants specifically cross-sell T-Shirts (athletic pairing); every other pant
        // (formal, jeans, polo fit, cotton, etc.) cross-sells Shirts.
        const isTrackOrCargoPant = isCargoTrackPant(addedProduct) || isJogger(addedProduct) || isTrouser(addedProduct) ||
            effectiveCategory.toLowerCase().includes('track') ||
            (addedProduct.name || '').toLowerCase().includes('track') ||
            effectiveCategory.toLowerCase().includes('trach') ||
            (addedProduct.name || '').toLowerCase().includes('trach') ||
            effectiveCategory.toLowerCase().includes('cargo') ||
            (addedProduct.name || '').toLowerCase().includes('cargo');

        if (isTrackOrCargoPant) {
            offerLabel = 'Matching T-Shirts';
            promoCategory = 'T-Shirts';
            matcher = (candidate) => isTShirtCategory(candidate.category, candidate.name);
        } else {
            offerLabel = 'Matching Shirts';
            promoCategory = 'Shirts';
            matcher = (candidate) => isShirtCategory(candidate.category, candidate.name) && !isTShirtCategory(candidate.category, candidate.name);
        }
    } else if (addedParent === 'Shorts') {
        offerLabel = 'Matching T-Shirts';
        promoCategory = 'T-Shirts';
        matcher = (candidate) => isTShirtCategory(candidate.category, candidate.name);
    } else if (addedParent === 'Shirts') {
        offerLabel = 'Matching Pants';
        promoCategory = 'Pants';
        matcher = (candidate) => isBottomWearProduct(candidate);
    } else {
        offerLabel = 'Matching Pants';
        promoCategory = 'Pants';
        matcher = (candidate) => isBottomWearProduct(candidate);
    }

    const candidates = allProducts.filter(candidate => {
        if (candidate.id === addedProduct.id) return false;
        if (isExcluded(candidate.id)) return false;
        if (Number(candidate.stock) <= 0) return false;
        if (!hasValidPrice(candidate)) return false;

        return matcher(candidate);
    });

    return {
        offerLabel,
        promoCategory,
        candidates
    };
}

// Helper to retrieve customer's last order details
async function getCustomerLastOrder(phone) {
    try {
        const cleanPhone = String(phone).trim();
        const { data, error } = await supabase
            .from('orders')
            .select('customer_name, customer_phone, customer_address')
            .eq('customer_phone', cleanPhone)
            .order('date', { ascending: false })
            .limit(1);
        if (error) throw error;
        if (data && data.length > 0) {
            return data[0];
        }
    } catch (err) {
        console.error("Error fetching customer last order:", err);
    }
    return null;
}

// Helper to initiate checkout
const startCheckout = async (session, from = null, products = []) => {
    if (!session.cart || session.cart.length === 0) {
        return goToTopCategoryMenu(session, products, "Your cart is empty. 😊 Please select a category to start shopping.");
    }

    if (from) {
        const lastOrder = await getCustomerLastOrder(from);
        if (lastOrder && lastOrder.customer_address && lastOrder.customer_name) {
            session.state = "AWAITING_CHECKOUT_USE_SAVED_ADDRESS";
            session.orderDetails = {
                customerName: lastOrder.customer_name,
                customerPhone: lastOrder.customer_phone || from,
                customerAddress: lastOrder.customer_address,
                paymentMethod: 'UPI'
            };

            let cartSummary = `🛒 *Your Cart:*\n\n`;
            session.cart.forEach((item, i) => {
                cartSummary += `${i + 1}. ${item.color ? item.color + ' ' : ''}${item.product || item.name} (${item.size}) - Qty: ${item.qty || 1} - ₹${Number(item.price) * (item.qty || 1)}\n`;
            });
            const cartTotal = session.cart.reduce((sum, item) => sum + Number(item.price) * (item.qty || 1), 0);
            cartSummary += `\n💰 Total: ₹${cartTotal}\n\n`;

            return {
                sendButtons: {
                    body: `${cartSummary}We found a saved address from your previous order:\n\n👤 *Name:* ${lastOrder.customer_name}\n📞 *Phone:* ${lastOrder.customer_phone || from}\n🏠 *Address:* ${lastOrder.customer_address}\n\nWould you like to use this saved address?`,
                    buttons: [
                        { id: 'use_saved_yes', title: '✅ Yes, Use Saved' },
                        { id: 'use_saved_no', title: '✍️ Enter New Address' }
                    ]
                },
                sendImages: []
            };
        }
    }

    let cartSummary = `🛒 *Your Cart:*\n\n`;
    session.cart.forEach((item, i) => {
        cartSummary += `${i + 1}. ${item.color ? item.color + ' ' : ''}${item.product || item.name} (${item.size}) - Qty: ${item.qty || 1} - ₹${Number(item.price) * (item.qty || 1)}\n`;
    });
    const cartTotal = session.cart.reduce((sum, item) => sum + Number(item.price) * (item.qty || 1), 0);
    cartSummary += `\n💰 Total: ₹${cartTotal}\n\nThank you for shopping! Let's get your delivery details step-by-step. 😊\n\n👤 Please enter your *Full Name*:`;
    session.state = "AWAITING_CHECKOUT_NAME";
    session.orderDetails = { customerName: '', customerPhone: '', customerAddress: '', paymentMethod: 'UPI' };
    return { replyText: cartSummary, sendImages: [] };
};

// =============================
// Intent Detection & Routing Layer
// =============================

// Shared with the SEARCH case in handleIntent below — hoisted so detectIntent's catalog check
// (looksLikeProductQuery) uses the exact same cleaning/stopword rules as the real match, instead
// of a second, drifting copy.
const SEARCH_EN_STOP = new Set(['is', 'are', 'available', 'do', 'you', 'have', 'any', 'the', 'a', 'an',
    'in', 'stock', 'please', 'send', 'show', 'get', 'got', 'what', 'which', 'want', 'need',
    'needed', 'wanted', 'wants', 'i', 'my', 'me', 'us', 'we', 'this', 'that', 'one', 'ones',
    'looking', 'for', 'tell', 'me', 'price', 'cost', 'how', 'much', 'under', 'below', 'less',
    'than', 'find', 'display', 'search', 'some', 'can', 'give', 'look',
    // Quantity/order-question filler & browsing keywords
    'pieces', 'piece', 'pcs', 'pc', 'qty', 'quantity', 'single', 'minimum', 'min',
    'collection', 'collections', 'catalog', 'catalogue', 'model', 'models', 'design', 'designs',
    'item', 'items', 'variety', 'varieties', 'photo', 'photos', 'image', 'images', 'pic', 'pics',
    'picture', 'pictures', 'sample', 'samples', 'link', 'links', 'details', 'detail', 'list', 'showcase']);
const SEARCH_TA_STOP = new Set(['iruka', 'irukkuma', 'irukka', 'iruku', 'irruku', 'iruke', 'pakanum',
    'vaikanum', 'panunga', 'sollu', 'kodu', 'kudu', 'da', 'bro', 'anna', 'sir', 'madam', 'la', 'ku',
    'ah', 'ha', 'na', 'tharinga', 'kudunga', 'thareengala', 'venum', 'vendum', 'venam', 'vena',
    'enaku', 'eanku', 'yenaku', 'enakku', 'yenakku', 'naaku', 'kaatu', 'kaattunga', 'hai',
    'padam', 'padangal', 'kaatunga', 'paakanum',
    // Additional intent-filler verbs ("send it", "needed") that aren't covered above — stripped
    // the same way as the rest of this set so they never participate in catalog scoring.
    'anuppu', 'anuppunga', 'vendiyathu', 'vendiathu',
    // Common misspellings of "colour"/"color" — meaningless for matching (the actual color comes
    // from a COLOR_KEYWORDS term like "cream"), so they're dropped here rather than left to drag
    // down scoreCategoryMatches's catalog-overlap score with noise.
    'colur', 'colour', 'color', 'culer', 'colr',
    'வேணும்', 'இருக்கா', 'பாருங்க', 'எனக்கு']);

// Normalizes common spelling variants — applied to both the customer's query and product fields
// so e.g. "t-shirt"/"tshirts"/"T-Shirts" all collapse to the same comparable token.
const normalizeSearchSpelling = (s) => s
    // "Lenin Plain" is the catalog's real (typo'd) category name for linen shirts — common
    // misspellings of "linen" itself need to collapse onto that same "lenin" token too, not
    // just the correctly-spelled word.
    .replace(/\b(?:linen|lelin)\b/g, 'lenin')
    // "t shirt"/"t-shirt"/"tshirts"/"t.shirt" AND typo'd variants missing the final "t" (e.g.
    // "t.shirs", "tshirs", "T.shirs L size venum") all collapse to "tshirt" here, before the
    // word ever becomes a standalone "shirt"/"shirts" term — otherwise a typo'd T-Shirt mention
    // loses its leading "t" to punctuation-stripping, the remaining "shirs" gets fuzzy-corrected
    // to the generic "shirt" (see findFuzzyCatalogMatch), and the T-Shirt signal is gone entirely,
    // leaving a bare "shirt" that can match into the unrelated "Shirts" (formal shirts) group —
    // e.g. "White Shirts" — instead of "T-Shirts". The separator between "t" and "shirt" is `*`
    // (zero or more), not `?` (zero or one), because real catalog category names use a hyphen AND
    // a space together ("White Collar T- Shirts", "Round Neck T- Shirts", "T- Shirts") — with `?`
    // that two-character gap never collapsed, so "white collar t- shirts" indexed as bare stray
    // words "white"/"t-"/"shirts" instead of "tshirt", letting it wrongly tie/outscore the real
    // "White Shirts" category on a plain "white shirt" search.
    .replace(/\bt[.\s-]*shirt?s?\b/g, 'tshirt')
    .replace(/\bparty\s*wear\b/g, 'party wear')
    .replace(/\bpartywear\b/g, 'party wear')
    .replace(/\bboot\s*cuts?\b/g, 'bootcut')
    .replace(/\bphants?\b/g, 'pant')
    .replace(/\bpants?\b/g, 'pant')
    .replace(/\bfoot\s*bal+s?\b/g, 'football')
    .replace(/\bjeans?\b/g, 'jeans')
    .replace(/\bjens\b/g, 'jeans')
    .replace(/\bshrt\b/g, 'shirt')
    .replace(/\bshir\b/g, 'shirt')
    .replace(/\bhood(?:ies|ie|ys)?\b/g, 'hoody')
    .replace(/\bjackets?\b/g, 'jacket')
    .replace(/\bjakets?\b/g, 'jacket')
    .replace(/\btrousers?\b/g, 'trouser')
    .replace(/\btraks?\b/g, 'track')
    .replace(/\btrach\b/g, 'track')
    .replace(/\b3\s*pcs?\b/g, '3pcs')
    .replace(/\b3\s*piece(?:s)?\b/g, '3pcs');

// Parentheses are stripped alongside the rest of the punctuation so a colour typed the same way
// the catalog itself names variants (e.g. "(Navy Blue)") still tokenizes to plain "navy"/"blue"
// words instead of "(navy"/"blue)". Shared by cleanSearchQuery (the customer's query) AND
// buildCatalogIndex (product/category names) below — both sides tokenize the same "(Colour)"
// naming convention, so both need this same stripping or a parenthesised colour word silently
// stops contributing to that product's category score without ever erroring (see buildCatalogIndex).
const stripSearchPunctuation = (s) => s.replace(/[?!.,'"()]/g, ' ').replace(/\s+/g, ' ').trim();

function cleanSearchQuery(rawText) {
    return normalizeSearchSpelling(
        stripSearchPunctuation(
            (rawText || '').toLowerCase()
                .replace(/(?:under|below|less than)\s*₹?\s*\d+/g, '')
        )
    );
}

// Plain Levenshtein edit distance — used by findFuzzyCatalogMatch below to tell a typo of a real
// catalog word (e.g. "lelin" vs "lenin") apart from a word for something genuinely not in the
// catalog (e.g. "korean"), which used to be conflated as the same kind of "noise" (see Bug 1 in
// the commit that first added makeSearchTerms's catalog-drop pass).
function levenshteinDistance(a, b) {
    const m = a.length, n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            dp[i][j] = a[i - 1] === b[j - 1]
                ? dp[i - 1][j - 1]
                : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
        }
    }
    return dp[m][n];
}

// True if `term` isn't a literal catalog match but is a plausible typo of one — e.g. "lelin" is
// distance 1 from "lenin". The distance cap scales with word length so short words need a near-
// exact match (avoiding accidental matches like "wite"->"wine") while longer words tolerate one
// extra typo; either way it stays far short of unrelated real words like "korean" (distance >= 3
// from every catalog word), so those are never mistaken for a misspelling of something we carry.
function findFuzzyCatalogMatch(term, vocabulary) {
    if (term.length < 4) return null;
    const maxDistance = term.length <= 5 ? 1 : 2;
    for (const word of vocabulary) {
        if (Math.abs(word.length - term.length) > maxDistance) continue;
        if (levenshteinDistance(term, word) <= maxDistance) return word;
    }
    return null;
}

// Exported for lib/intents.js's colour-context matcher (matchColorQuery) — the same loose
// full-name/category/color/pattern substring fallback a normal SEARCH colour match uses.
export function searchTermMatches(p, term) {
    const cats = Array.isArray(p.categories) && p.categories.length > 0
        ? p.categories : [p.category];
    return normalizeSearchSpelling((p.name || '').toLowerCase()).includes(term) ||
        cats.some(c => normalizeSearchSpelling((c || '').toLowerCase()).includes(term)) ||
        (p.color || '').toLowerCase().includes(term) ||
        (p.pattern || '').toLowerCase().includes(term);
}

// Lightweight suffix stripper so query words like "checked"/"checks" or "stripes" line up with
// catalog words like "check"/"stripe" without needing a hardcoded synonym table.
function simpleStem(word) {
    if (!word || word.length <= 3) return word;
    if (word.endsWith('ies') && word.length > 4) return word.slice(0, -3) + 'y';
    if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
    if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
    if (word.endsWith('es') && word.length > 4) return word.slice(0, -2);
    if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) return word.slice(0, -1);
    return word;
}

// Builds a catalog-driven index from the live in-stock product list: for every word that
// appears in a product's category/name, record which categories it points to and whether the
// hit was a category-name word (stronger signal, weight 2) or only a product-name word (weight
// 1). This replaces hardcoded brand/keyword lists — any catalog word (e.g. "polo", "branded",
// "stripe") becomes searchable automatically because it is read straight from Supabase data.
function buildCatalogIndex(inStockProducts) {
    const index = new Map(); // word -> Map(category -> weight)
    const vocab = new Set();

    const addWord = (word, category, weight) => {
        if (!word || word.length < 2) return;
        vocab.add(word);
        if (!index.has(word)) index.set(word, new Map());
        const catMap = index.get(word);
        catMap.set(category, Math.max(catMap.get(category) || 0, weight));
    };

    for (const p of inStockProducts) {
        // Union (not either/or) of p.category and p.categories[]: for some products the specific
        // subcategory name (e.g. "Branded Shirts") only lives in the singular p.category field
        // while p.categories[] holds just the generic parent tag (e.g. ["Shirts"]) — using only
        // one source would silently drop the other's words from the index.
        const catSet = new Set();
        if (Array.isArray(p.categories)) p.categories.forEach(c => c && catSet.add(c));
        if (p.category) catSet.add(p.category);
        const cats = Array.from(catSet);
        for (const cat of cats) {
            if (!cat) continue;
            const catWords = normalizeSearchSpelling(stripSearchPunctuation(cat.toLowerCase())).split(/\s+/);
            for (const w of catWords) {
                addWord(w, cat, 2);
                addWord(simpleStem(w), cat, 2);
            }
            const nameWords = normalizeSearchSpelling(stripSearchPunctuation((p.name || '').toLowerCase())).split(/\s+/);
            for (const w of nameWords) {
                addWord(w, cat, 1);
                addWord(simpleStem(w), cat, 1);
            }
            // p.color/p.pattern are product-attribute fields that don't always also appear as a
            // literal word in the category or product name (e.g. a "wine" colored item whose
            // name never says "wine") — index them too so a pure color/pattern word still scores
            // and never falsely trips hasUnmatchedTerm in scoreCategoryMatches below.
            if (p.color) addWord(p.color.toLowerCase().trim(), cat, 1);
            if (p.pattern) {
                normalizeSearchSpelling(p.pattern.toLowerCase()).split(/\s+/).forEach(w => addWord(w, cat, 1));
            }
        }
    }
    return { index, vocab };
}

// Scores every category the queryWords could refer to by summing per-word weights from the
// catalog index (built fresh per request in buildCatalogIndex). hasUnmatchedTerm is true when a
// meaningful word matches nothing at all in the catalog, signalling we should fall back to the
// generic "couldn't find that" reply rather than guessing.
//
// nameOnlyWords (typically the query's recognized colour words - see colorTerms in the SEARCH
// case) restricts those specific words to weight-2 "this word is literally part of the category's
// own name" hits only, discarding their weight-1 hits ("some product in this OTHER category
// happens to mention the word in its title/color field"). Without this, a single Lenin Plain
// Shirts listing named "Lenin plain shirt (White)" leaks a weight-1 "white" hit into Lenin Plain
// Shirts' score, which - stacked on "lenin"(2) + "shirt"(2) - let it outscore the actual "White
// Shirts" category (2+2=4) on a query like "linen shirt white", so the bot showed the wrong
// product/link entirely. Colour words are still free to score normally as a *filter* once a
// category is chosen (see the colorTerm handling after bestCategory is picked) - this only keeps
// them from letting incidental title mentions hijack which category gets picked in the first place.
function scoreCategoryMatches(queryWords, catalogIndex, catalogVocab, nameOnlyWords = new Set()) {
    const scores = new Map(); // category -> score
    let hasUnmatchedTerm = false;

    for (const word of queryWords) {
        // word and simpleStem(word) are often identical (e.g. "shirt") — dedupe candidates and
        // take the max weight per category across them, so a single query word never gets summed
        // into the same category's score twice.
        const candidates = new Set([word, simpleStem(word)]);
        const wordCatWeights = new Map(); // category -> best weight for THIS query word only
        for (const cand of candidates) {
            if (catalogIndex.has(cand)) {
                for (const [cat, weight] of catalogIndex.get(cand)) {
                    wordCatWeights.set(cat, Math.max(wordCatWeights.get(cat) || 0, weight));
                }
            }
        }
        let matched = wordCatWeights.size > 0;
        if (!matched) {
            const fuzzy = findFuzzyCatalogMatch(word, catalogVocab);
            if (fuzzy && catalogIndex.has(fuzzy)) {
                matched = true;
                for (const [cat, weight] of catalogIndex.get(fuzzy)) {
                    wordCatWeights.set(cat, Math.max(wordCatWeights.get(cat) || 0, weight));
                }
            }
        }
        // Only restrict to weight-2 hits when a category is genuinely NAMED after this colour
        // somewhere in the catalog (e.g. "White Shirts") - if no such category exists (e.g. "grey"
        // with no "Grey Shirts" category), the weight-1 per-product hit is the ONLY signal telling
        // us which category actually carries that colour, so it must still count normally.
        const hasNameLevelHit = [...wordCatWeights.values()].some(w => w >= 2);
        const isNameOnlyWord = nameOnlyWords.has(word) && hasNameLevelHit;
        for (const [cat, weight] of wordCatWeights) {
            if (isNameOnlyWord && weight < 2) continue;
            scores.set(cat, (scores.get(cat) || 0) + weight);
        }
        if (!matched) hasUnmatchedTerm = true;
    }

    return { scores, hasUnmatchedTerm };
}

// Routing-only check (used by detectIntent below): true if the message contains a real catalog
// word — matches some in-stock product's name/category/color/pattern, or a known color — even
// without an exact parent-category word like "shirt"/"pant" (e.g. "polo fit cream" matches the
// "Polo Fit Pant" category via "polo"/"fit"). Terms of length <= 2 are ignored so short noise
// words can never trigger this on their own.
function looksLikeProductQuery(rawText, products) {
    const inStock = products.filter(p => Number(p.stock) > 0);
    const terms = cleanSearchQuery(rawText).split(/\s+/)
        .filter(w => w.length > 2 && !SEARCH_EN_STOP.has(w) && !SEARCH_TA_STOP.has(w));
    return terms.some(term => COLOR_KEYWORDS.includes(term) || inStock.some(p => searchTermMatches(p, term)));
}

// Real-catalog guard for the isCOD FAQ branch in detectIntent below: a category can be literally
// named with "COD" in it (e.g. "COD T-Shirts", a collection WooCommerce-side where Cash on
// Delivery actually is offered) — a customer typing "cod t shirt", the full product name ("cod t
// shirt off white"), or even a bare "cod"/"cod available"/"cod iruka" is, in this store, always
// answerable with that real COD-branded collection (shop owner's explicit call: any "cod" mention
// should surface it), so none of those must fall into the blanket "Cash on Delivery not available"
// FAQ reply. Matches word-by-word (same substring-per-term approach as searchTermMatches/
// looksLikeProductQuery above) against category+name text pulled live from `products`, never a
// hardcoded category list, so a newly added COD-branded category is picked up automatically on
// the next product sync — no code change needed here when the catalog changes. Only the literal
// word "cod" gates this — spelled-out phrasing ("cash on delivery", "cash payment") never
// contains that token, so those still correctly fall through to the FAQ reply.
function matchesCodCatalogCategory(text, products) {
    const words = (text || '').toLowerCase().split(/[^a-z0-9]+/)
        .filter(w => w.length > 1 && !SEARCH_EN_STOP.has(w) && !SEARCH_TA_STOP.has(w));
    if (!words.includes('cod')) return false;

    for (const p of products) {
        const cats = Array.isArray(p.categories) && p.categories.length > 0 ? p.categories : [p.category];
        for (const c of cats) {
            if (!c || !c.toLowerCase().includes('cod')) continue;
            // Hyphens/spaces stripped so "tshirt" (no space) still matches a catalog "T-Shirts".
            const haystack = `${c.toLowerCase()} ${(p.name || '').toLowerCase()}`.replace(/[^a-z0-9]+/g, '');
            if (words.every(w => haystack.includes(w))) return true;
        }
    }
    return false;
}

// Matches an Instagram/Facebook/YouTube link in an INCOMING customer message — e.g. a customer
// pasting a Reel/post link and asking "is this available". Checked against the raw user message
// (see the early-return in _handleSalesAssistantJS below), never against anything the bot itself
// sends, so a website link we send back can't ever be mistaken for this case. We can't open or
// parse these links to know which product they mean, so this short-circuits straight to
// SOCIAL_MEDIA_LINK_REPLY instead of letting the URL fall into SEARCH as meaningless free text
// (where it used to either misfire on the wrong category or trip the out-of-stock fallback).
const SOCIAL_MEDIA_LINK_REGEX = /(?:https?:\/\/)?(?:www\.)?(?:instagram\.com|facebook\.com|fb\.watch|youtube\.com|youtu\.be)/i;

// Exact Tanglish wording requested — do not translate or reword.
const SOCIAL_MEDIA_LINK_REPLY = `😊 Sorry , Instagram/Facebook link direct ah open panna mudiyathu.

Video la irukura product name type pannunga, naan check panni solleren 👕

Illana *menu* type pannunga, categories paathu website la  paarunga 🛍️`;

// ─── Shared FAQ-path constants (also referenced by the AI classifier, when enabled) ───
// Kept together here, away from the AI-classifier-only section further down, so removing/
// disabling that section can never take these out from under the keyword path.

// States where the bot is actively waiting for a specific raw number (phone/pincode),
// so a bare numeric message must NOT be hijacked as an order-id lookup.
const NUMERIC_INPUT_STATES = ['AWAITING_CHECKOUT_PHONE', 'AWAITING_CHECKOUT_PINCODE'];

// Standalone color question with no product/category mentioned at all (e.g. "colours", "colors
// available?", "enna colour irukku") — checked in the FAQ fallback chain below, well after
// detectIntent's SEARCH-routing checks (parentCategories/searchKeywords/looksLikeProductQuery)
// have already failed to find a category match, and before the final buildGuidedFallbackReply().
// Reaching that FAQ chain at all already implies no category/product keyword was recognized —
// SEARCH always returns its own reply and never falls through here — so this only needs to check
// for a color word, not separately re-verify the absence of a category word.
const GENERIC_COLOR_INQUIRY_REPLY = `🎨 Yes! We have lots of colours available across all our collections 😊

Check them out here 👇
${SHOP_URL}

Illana product name sollunga (e.g. "plain shirt"), naan exact colours kaatturen!`;

// Session states where a typed "yes"/"no"/"ok" (or other short reply) must progress a specific
// pending decision (cart/order/cancel confirmation, structured data entry like checkout
// name/address, size/model-number selection) rather than be reinterpreted as a new free-text
// request. Used both to gate the ACKNOWLEDGMENT intent below (a bare "ok sir" mid-decision must
// resolve that decision, not get the generic "Got it!" reply) and, when the AI classifier is
// enabled, to keep the AI from intercepting these same structured states.
const ACTIVE_DECISION_STATES = new Set([
    ...NUMERIC_INPUT_STATES,
    'AWAITING_CHECKOUT_NAME',
    'AWAITING_CHECKOUT_ADDRESS',
    'AWAITING_CHECKOUT_USE_SAVED_ADDRESS',
    'AWAITING_PRODUCT_SIZE',
    'AWAITING_MODEL_SELECTION',
    'AWAITING_CART_CONFIRM',
    'AWAITING_MORE_ITEMS',
    'AWAITING_HELP_CONFIRM',
    'AWAITING_ORDER_CONFIRMATION',
    'AWAITING_PENDING_CART_DECISION',
    'AWAITING_POST_ADD_TO_CART_DECISION',
    'AWAITING_RECOMMENDATION_CHOICE',
    'AWAITING_CANCEL_NO_CART_DECISION',
    'AWAITING_CANCEL_PENDING_DECISION',
    'AWAITING_CART_SUMMARY_DECISION'
]);

// True if `text` is ONLY digits plus light separators (commas, "&", "and", whitespace/newlines)
// — e.g. "1,2 & 3", "1 2 3", "1\n2\n3" — as opposed to ordinary free text that merely contains a
// digit somewhere (e.g. "I want 5 shirts" or an order ID like "4406"), which must never be
// hijacked as a numbered-menu reply. A single bare number (e.g. "5") also passes this check —
// callers combine it with extractMenuNumbers below to handle both the one-number and
// multiple-numbers case with the same code path.
function isNumbersOnlyText(text) {
    const stripped = (text || '').replace(/\band\b/gi, ' ').replace(/[,&\s]+/g, ' ').trim();
    return stripped.length > 0 && /^\d+(\s+\d+)*$/.test(stripped);
}

// Extracts every standalone integer token from free text (e.g. "1,2 & 3" -> [1,2,3]). \d+ matches
// each contiguous digit run as ONE number, so a multi-digit value is never split into separate
// digits — only meaningful once isNumbersOnlyText has already confirmed the message is a
// numbers-only menu reply, not order-ID lookup text (handled separately, much earlier).
function extractMenuNumbers(text) {
    const matches = (text || '').match(/\d+/g);
    return matches ? matches.map(m => parseInt(m, 10)) : [];
}

// Appended to a numbered-menu reply when the customer listed more than one number at once (e.g.
// "1,2 & 3") — we act on the first one rather than either spamming every option back-to-back or
// rejecting the whole message as unparseable (see MULTIPLE_CATEGORY_NOTE callers below).
const MULTIPLE_CATEGORY_NOTE = "நீங்க பல categories சொன்னீங்க. இதோ முதல்லது 👇 வேற category பாக்கணும்னா இன்னொரு number அனுப்புங்க.";

// ─── GREETING matching (used by detectIntent's GREETING check below) ───
// Base words match on their own; phrases are multi-word greetings matched whole. Tamil entries
// are listed verbatim (toLowerCase()/trim() in detectIntent don't affect Tamil script, only the
// Latin-script ones), including "vணக்கம்" — a common mixed-script mistype of "வணக்கம்" left in
// deliberately so it still matches.
const GREETING_BASE_WORDS = [
    'hi', 'hii', 'hai', 'haii', 'hay', 'hey', 'hello', 'helo', 'yo', 'sup',
    'gm', 'ge', 'namaste', 'namaskaram',
    'vanakkam', 'vanakam', 'vணக்கம்',
    'வணக்கம்', 'ஹாய்', 'ஹலோ'
];
const GREETING_PHRASES = [
    'good morning', 'good evening', 'good afternoon', 'good night',
    'வணக்கம் சார்', 'வணக்கம் அண்ணா', 'காலை வணக்கம்', 'மாலை வணக்கம்',
    'kaalai vanakkam', 'maalai vanakkam'
];
// Address terms a greeting is commonly suffixed with — kept separate from GREETING_PHRASES so
// e.g. "hai sir"/"hello boss"/"good morning sir" all match without enumerating every combination.
const GREETING_SUFFIXES = ['sir', 'bro', 'anna', 'madam', 'boss', 'sami'];
const GREETING_EMOJI = '[\u{1F64F}\u{1F44B}]'; // 🙏 (folded hands), 👋 (waving hand)
// Base words/phrases matched at either the head of the message or (after an address suffix)
// a second time — this is what lets a combined greeting like "Hai sir good evening" match: a
// base word ("hai"), an address suffix ("sir"), then a second full greeting phrase ("good
// evening"), all still anchored so trailing non-greeting text after them still fails the match.
const GREETING_TOKENS = [...GREETING_PHRASES, ...GREETING_BASE_WORDS].sort((a, b) => b.length - a.length).join('|');
const GREETING_REGEX = new RegExp(
    '^(?:' + GREETING_TOKENS + ')' +
    '(?:\\s*,?\\s*(?:' + GREETING_SUFFIXES.join('|') + '))*' +
    '(?:\\s*,?\\s*(?:' + GREETING_TOKENS + '))?' +
    '(?:\\s*,?\\s*(?:' + GREETING_SUFFIXES.join('|') + '))*' +
    '(?:\\s*' + GREETING_EMOJI + ')*' +
    '\\s*[!.,]*\\s*$',
    'iu'
);

// ─── ACKNOWLEDGMENT matching (used by detectIntent's ACKNOWLEDGMENT check below) ───
// Same shape as GREETING_REGEX: base words match on their own, phrases are multi-word
// acknowledgments matched whole, both optionally followed by an address suffix and/or emoji.
// "thanks"/"thank you"/"tq"/"ty"/"நன்றி" are included for completeness but in practice the
// existing THANKS check (below, in detectIntent) already catches those first and gives a more
// specific "You're welcome!" reply — this regex only ends up handling them if THANKS doesn't.
const ACK_BASE_WORDS = [
    'ok', 'okay', 'okk', 'okey', 'k', 'kk', 'sure', 'alright', 'alrite', 'fine', 'good', 'great',
    'nice', 'done', 'yes', 'ya', 'yeah', 'yep', 'yup', 'aye', 'roger', 'super',
    'thanks', 'tq', 'ty', 'sari', 'seri', 'aama', 'aamaa', 'aam',
    'hmm', 'hm', 'mmm', 'mm', 'varen',
    '\u{1F44D}', '\u{1F64F}', // 👍 🙏
    'சரி', 'ஆமா', 'ஆம்', 'ஓகே', 'நன்றி', 'தேங்க்ஸ்'
];
const ACK_PHRASES = [
    'thank you', 'ok da', 'சரி சார்',
    'visit directly', 'i will visit', 'ok i will come', 'naan varen'
];
// Casual Tanglish address/filler suffixes an acknowledgment is commonly said with — "da"/"na"/"pa"
// here are distinct from GREETING_SUFFIXES (sir/bro/anna/madam/boss/sami also apply to ack).
const ACK_SUFFIXES = ['sir', 'bro', 'anna', 'madam', 'boss', 'sami', 'da', 'na', 'pa'];
const ACK_EMOJI = '[\u{1F44D}\u{1F64F}\u{1F60A}\u{2705}]'; // 👍 🙏 😊 ✅
const ACK_REGEX = new RegExp(
    '^(?:' + [...ACK_PHRASES, ...ACK_BASE_WORDS].sort((a, b) => b.length - a.length).join('|') + ')' +
    '(?:\\s*,?\\s*(?:' + ACK_SUFFIXES.join('|') + '))*' +
    '(?:\\s*' + ACK_EMOJI + ')*' +
    '\\s*[!.,]*\\s*$',
    'iu'
);

function detectIntent(text, products = [], session = null) {
    const t = text.toLowerCase().trim();

    // Customer typing a delivery complaint unprompted (e.g. "not delivered", "already
    // ordered but not deliver") — must resolve regardless of session state, since this can
    // be the very first thing they type. Without this check it used to fall through to
    // free-text product search and return a confusing "out of stock" reply. No order id is
    // attached here (this is free text, not a structured button reply), so the
    // ORDER_DELIVERY_COMPLAINT handler just acknowledges and provides contact numbers.
    // Matched as SUBSTRINGS so multi-word messages like "Already I am ordered but not
    // deliver" are caught even when surrounded by other words.
    const deliveryComplaintPhrases = [
        'not deliver', 'not received', 'not yet deliver',
        'order not deliver', 'already ordered', 'where is my order',
        'order not come', 'parcel not come', 'item not received',
        'product not received', 'when will deliver', 'delivery not done',
        'not got', 'not yet received', 'deliver aagala', 'deliver pannala',
        'parcel vanthu', 'vanthucha',
        // Legacy exact-match phrase ids from button replies
        'order_not_delivered', '❌ not delivered', '❌ order not delivered'
    ];
    if (deliveryComplaintPhrases.some(phrase => t.includes(phrase))) {
        return { type: 'ORDER_DELIVERY_COMPLAINT', orderRowId: null, orderDisplayNumber: null };
    }

    // Global Cancel trigger
    const excludeIntents = ['cancel_continue_shopping', 'cancel_exit_shopping', 'cancel_clear_exit', 'cancel_checkout'];
    if (!excludeIntents.includes(t) && (t === 'cancel' || t === '❌ cancel' || t === 'cancel_shopping' || t === 'cancel_order' || t === 'confirm_order_cancel')) {
        return { type: 'CANCEL_SHOPPING' };
    }

    // Order Help submenu: while awaiting a 1-4 choice, intercept it BEFORE any other routing
    // (category numbers, search, cart flow) so it can't be mistaken for a subcategory/product pick.
    // Anything other than a 1-4 digit clears the flag here and falls through to normal routing,
    // so a stale flag can't hijack a later category/product number.
    if (session && session.awaitingOrderHelpChoice) {
        if (/^[1-4]$/.test(t)) {
            return { type: 'ORDER_HELP_CHOICE', choice: t };
        }
        session.awaitingOrderHelpChoice = false;
    }

    // Main welcome-menu numeric selection: while awaiting a 1-9 reply to the redesigned main
    // menu, intercept it before any other routing (category-name search, greetings, etc.) so a
    // bare digit always resolves to the menu choice instead of being mistaken for something else.
    // A customer who lists several numbers at once (e.g. "1,2 & 3") almost certainly wants the
    // FIRST one acted on, not a confusing "couldn't find that" search miss — isNumbersOnlyText
    // requires the WHOLE message to be numbers+separators, so ordinary text that merely contains
    // a digit (e.g. "I want 5 shirts") is never misread as a menu choice.
    if (session && session.state === "AWAITING_MAIN_MENU_SELECTION" && isNumbersOnlyText(t)) {
        const menuNumbers = extractMenuNumbers(t).filter(n => n >= 1 && n <= 9);
        if (menuNumbers.length > 0) {
            return { type: 'MAIN_MENU_SELECT', choice: String(menuNumbers[0]), multipleFound: menuNumbers.length > 1 };
        }
    }

    // Intro menu triggers (the two buttons shown on greeting)
    // Accept the typed phrase too (not just the button id) — referenced by the generic
    // fallback reply, so it needs to actually resolve to the order-help menu.
    if (t === 'order_enquiry' || t === 'order enquiry' || t === 'order inquiry' || t === 'order_help' || t === 'order help') {
        console.log('[IntroMenu] order enquiry triggered');
        return { type: 'ORDER_HELP' };
    }
    if (t === 'shop_now') {
        console.log('[IntroMenu] shop_now button clicked — routing to flat subcategory list');
        return { type: 'SHOP_MORE' };
    }
    if (t === 'customer_support' || t === 'customer support') {
        console.log('[IntroMenu] customer_support triggered');
        return { type: 'CUSTOMER_SUPPORT' };
    }
    if (ORDER_GUIDANCE_VIDEO_ENABLED && (t === 'order_guidance_video' || t === 'order guidance video' || t === 'video guide' || t === 'order video')) {
        console.log('[IntroMenu] order_guidance_video triggered');
        return { type: 'ORDER_GUIDANCE_VIDEO' };
    }
    if (t === 'location' || t === 'store location') {
        console.log('[IntroMenu] location triggered');
        return { type: 'LOCATION' };
    }

    // Global Shop More trigger — always navigate to category list regardless of current state
    if (t === 'shop_more' || t === 'shop more') {
        return { type: 'SHOP_MORE' };
    }

    // 0. CATEGORY keyword routing when a promo category exists
    if (session && session.promoCategory && (t === 'category' || t === 'view category' || t === 'show category' || t.includes('view collection') || t.includes('show collection'))) {
        return { type: 'CATEGORY', category: session.promoCategory };
    }

    // 1. HUMAN Intent
    const humanKeywords = ['owner', 'human', 'customer support', 'call me', 'agent', 'support', 'talk to owner', 'contact owner', 'connect to human', 'chat with owner', 'human mode'];
    if (humanKeywords.some(k => t.includes(k))) {
        return { type: 'HUMAN' };
    }

    // 1.5 ORDER/SUPPORT QUESTIONS — chat logs showed these falling through to either the old
    // generic "Super Collections, online orders only" STORE INFO reply or the catch-all "didn't
    // quite get that" fallback, frustrating customers who just wanted a phone number or to know
    // whether delivery/ordering works at all (one literally replied "You cheating me"). Checked
    // here — after HUMAN, before CHECKOUT/FAQ/SEARCH — so a descriptive phrase always resolves to
    // the right answer, but a bare digit (order-ID lookup, numbered-menu reply) is never affected
    // since none of these keyword lists match a lone number. "how to place order" in particular
    // must be checked before the CHECKOUT keyword match below, since it contains the substring
    // "place order" and would otherwise be misrouted into starting checkout.
    const customerCareKeywords = ['customer care number', 'customer care', 'shop number', 'customer number',
        'contact number', 'phone number', 'team number', 'care number'];
    if (customerCareKeywords.some(k => t.includes(k))) {
        return {
            type: 'FAQ',
            reply: `📞 You can reach our team directly here:\n+91 8668066503\n+91 7418755096\nWe're happy to help! 😊`
        };
    }

    // Distinct from the delivery-TIME FAQ below ("when will it arrive") — this customer wants
    // the courier tracking ID/link for an order already placed, so the reply is explicit about
    // needing the Order ID for tracking specifically instead of a generic "share your Order ID".
    const trackingKeywords = ['tracking number', 'tracking details', 'courier tracking', 'track my order',
        'track order', 'where is my order'];
    if (trackingKeywords.some(k => t.includes(k))) {
        return {
            type: 'FAQ',
            reply: `📦 To check your courier tracking, please share your Order ID (e.g. 4475) and our team will share the tracking details with you shortly.`
        };
    }

    const deliveryAvailabilityKeywords = ['delivery available', 'do you deliver', 'delivery pannuvingala',
        'shipping available', 'delivery aaguma', 'delivery panuvingala'];
    if (deliveryAvailabilityKeywords.some(k => t.includes(k))) {
        return {
            type: 'FAQ',
            reply: `🚚 Yes! We offer delivery across India with FREE Shipping on all orders. Just place your order on our website and we'll deliver to your doorstep! 😊`
        };
    }

    // ─── HOW_TO_ORDER: customer asking about the ordering PROCESS, not ready to order yet ───
    // Scoped to explicit "how (do/to) I order/buy/purchase" phrasing only — it must never catch
    // "I want to order [product]" (that's a ready-to-buy product query, handled later by the
    // category/search section) or anything about an existing order (status/tracking/complaint),
    // which are all matched above this block (deliveryComplaintPhrases at the very top of this
    // function, trackingKeywords just above) or — for "order status" specifically — by the
    // fallback FAQ chain further down in _handleSalesAssistantJS, since no keyword here contains
    // "status". Checked before CHECKOUT below since "how to place order"/"how to buy" would
    // otherwise be misread as a checkout trigger.
    const howToOrderKeywords = [
        'how to order', 'how to place order', 'how i place the order', 'how to ordee',
        'how do i order', 'ordering pannrathu epdi', 'order epdi pannarathu',
        'order epdi pannrathu', 'epdi order pannrathu', 'order panrathu epdi',
        'how to buy', 'how to purchase', "i don't know how to order", 'i dont know how to order',
        'order how', 'ordering how', 'how to order in website', 'website la epdi order pannrathu',
        'order eppadi', 'vangarathu epdi'
    ];
    if (howToOrderKeywords.some(k => t.includes(k))) {
        return { type: 'FAQ', reply: HOW_TO_ORDER_REPLY };
    }

    // ─── INTENT 1: Shop Address / Location Request ───
    // The exact-match 'location'/'store location' triggers above (checked earlier, before HUMAN)
    // already send a richer location card via sendLocationCard — this only catches the other
    // phrasings that fall through to here instead, e.g. "where is your shop". Skipped entirely
    // while the bot is mid-checkout collecting the CUSTOMER's own delivery address
    // (AWAITING_CHECKOUT_ADDRESS) — a reply like "Address: 12 Main Street..." there is normal
    // data entry, not a request for the shop's address, and must reach the existing checkout
    // address-capture handling further down instead of being hijacked by the bare "address"
    // trigger below.
    const isCollectingCheckoutAddress = session && session.state === 'AWAITING_CHECKOUT_ADDRESS';
    const shopLocationKeywords = [
        'address', 'address send me', 'send address', 'shop address', 'store address',
        'shop location', 'store location', 'where is your shop', 'shop enga', 'store enga',
        'kadai enga', 'location', 'shop located', 'address kudunga', 'where are you located',
        'shop where', 'shop place'
    ];
    if (!isCollectingCheckoutAddress && shopLocationKeywords.some(k => t.includes(k))) {
        return { type: 'FAQ', reply: SHOP_ADDRESS_REPLY };
    }

    // 2. CHECKOUT Intent
    const checkoutKeywords = ['checkout', 'place order', 'confirm order', 'buy now', 'buy', 'order confirm'];
    if (checkoutKeywords.some(k => t === k || (t.includes('checkout') && !t.includes('no_checkout') && !t.includes('no checkout') && !t.includes('no-checkout')) || t.includes('place order') || t.includes('confirm order') || t.includes('buy now'))) {
        return { type: 'CHECKOUT' };
    }

    // 3. CLEAR CART Intent
    const clearCartKeywords = ['clear cart', 'empty cart', 'reset cart', 'remove all', 'delete cart', 'cart clear'];
    if (clearCartKeywords.some(k => t.includes(k))) {
        return { type: 'CLEAR_CART' };
    }

    // Helper helper for checking word existence with fuzzy support
    const words = t.split(/\s+/).map(w => w.replace(/[?,.!:;()]/g, '').trim()).filter(Boolean);
    const matchesGroup = (wordsArr, group) => {
        return wordsArr.some(w => {
            return group.some(g => {
                if (w === g) return true;
                if (g.length > 3 && w.includes(g)) return true;
                if (w.length > 3 && g.includes(w)) return true;
                return false;
            });
        });
    };

    // 4. FAQ Intent

    // ─── COMPLAINT / PRICING PROBLEM Handler ───
    // Checked BEFORE all FAQ auto-replies. If the customer is reporting a fee bug,
    // checkout problem, or expressing "not fair" about charges, no automated FAQ
    // answer is appropriate — hand off to the human team instead.
    //
    // Two routes into this handler:
    //   A) Message contains a specific complaint phrase on its own ("not fair",
    //      "fee added", "per item", "per selection", etc.)
    //   B) Message mentions a delivery/shipping fee term AND a complaint signal
    //      word ("problem", "wrong", "issue", etc.) together.
    const _feeProblemPhrases = [
        'not fair', 'getting added', 'fee added', 'fee is added', 'per item',
        'per product', 'per selection', 'each selection', 'extra charge', 'extra fee',
        'double charge', 'charging extra', 'charge extra', 'unfair', 'wrong fee',
        'wrong charge', 'charge problem', 'fee problem', 'billing problem',
        'overcharged', 'over charged'
    ];
    const _checkoutComplaintSignals = [
        'problem', 'issue', 'error', 'bug', 'wrong', 'incorrect',
        'not right', 'cheating', 'not working', 'broken', 'glitch'
    ];
    const _deliveryFeeTerms = [
        'delivery fee', 'delivery charge', 'shipping fee',
        'shipping cost', 'shipping charge', 'courier fee', 'courier charge'
    ];
    const _hasFeeProblemPhrase = _feeProblemPhrases.some(k => t.includes(k));
    if (isDeliveryChargeComplaint(t)) {
        return {
            type: 'FAQ',
            reply: DELIVERY_CHARGE_SUPPORT_REPLY
        };
    }
    const _hasDeliveryFeeComplaint = _deliveryFeeTerms.some(k => t.includes(k)) &&
        _checkoutComplaintSignals.some(s => t.includes(s));

    if (_hasFeeProblemPhrase || _hasDeliveryFeeComplaint) {
        return {
            type: 'FAQ',
            reply: `🙏 Sorry for the trouble! This needs our team's attention.\n\nPlease contact us directly and we'll sort it out right away:\n📞 +91 8668066503\n📞 +91 7418755096`
        };
    }

    // ─── DELIVERY TIME Check (tightened) ───
    // Old approach: loose groupA+groupB combination — "each" matched "reach" and
    // "products" matched "product", so any message mentioning products falsely
    // triggered "7 working days" (e.g. a fee-per-item complaint). Replaced with
    // explicit phrase matching so only genuine delivery-time questions match.
    const isDeliveryTime =
        t.includes('delivery time') || t.includes('delivery days') ||
        t.includes('delivery duration') || t.includes('delivery takes') ||
        t.includes('delivery eppo') || t.includes('delivery naal') ||
        t.includes('how many days') || t.includes('how long delivery') ||
        t.includes('days to deliver') || t.includes('when will deliver') ||
        t.includes('when deliver') || t.includes('shipping time') ||
        t.includes('deliver agum') || t.includes('deliver varum') ||
        t.includes('evlo naal') || t.includes('evvalavu naal') ||
        t.includes('parcel eppo') || t.includes('order eppo') ||
        t.includes('delivery date') || t.includes('delivery when') ||
        t.includes('when will i get') || t.includes('edhana naal') ||
        t.includes('7 working days');

    if (isDeliveryTime) {
        return { type: 'FAQ', reply: '🚚 Delivery usually takes 7 working days across India with FREE Shipping! 😊\n\nFor your specific order status, please share your Order ID.' };
    }

    // ─── PAYMENT FAILURE / TRANSACTION COMPLAINT → support handoff ───
    // Checked before COD/online-payment-info below so a genuine failure complaint never gets
    // misread as either of those questions, and before the older generic paymentKeywords FAQ
    // further down (which would otherwise answer a failed-payment complaint with "Payment
    // Details: GPay/UPI..." — unhelpful when the customer is reporting money already gone).
    const paymentFailurePhrases = [
        'payment failed', 'payment fail', 'payment not successful', 'payment unsuccessful',
        'transaction failed', 'money deducted', 'amount deducted', 'payment issue',
        'payment problem', 'payment error', 'paid but', 'paid amount not'
    ];
    if (paymentFailurePhrases.some(p => t.includes(p))) {
        return { type: 'FAQ', reply: CUSTOMER_SUPPORT_MESSAGE };
    }

    // ─── INTENT 2: COD Match ───
    // Checked BEFORE "SHIPPING CHARGES" below — that combination match treats any message
    // containing both a "cash"-ish word and a "delivery"-ish word as a delivery-FEE question
    // (shipChargeGroupA includes 'cash', e.g. for "cash evlo" = "how much in cash"), which would
    // otherwise swallow a plain "cash on delivery" COD question first. COD intent is the more
    // common reading of "cash" + "delivery" together (including "cash on delivery or gpay" — the
    // customer is asking whether cash is an option, gpay being the alternative they're aware of),
    // so it must win that overlap. Multi-word/concatenated phrases (e.g. "delivery cash",
    // "cashondelivery") must be checked against the full text, not via matchesGroup's per-word
    // fuzzy containment — otherwise a single word like "delivery" gets treated as a match just
    // because it's a substring of a longer group entry (e.g. "cashondelivery".includes
    // ("delivery")), wrongly flagging plain delivery-related messages as COD requests. Scoped to
    // cash-specific phrasing only — bare "gpay"/"google pay"/"online payment"/"payment method"
    // questions are a different intent (see ONLINE_PAYMENT_INFO right below): those customers are
    // ready to pay online, which we DO support, so they must never get the "not available" reply.
    const codGroupA = ['cod', 'cash', 'pod'];
    const codPhraseGroupA = [
        'pay on delivery', 'payment on delivery', 'delivery cash', 'cashondelivery',
        'cash payment', 'cash la pay'
    ];
    const codGroupB = ['available', 'iruka', 'irukka', 'delivery', 'deliv', 'delei', 'delci'];
    const isCOD = words.includes('cod') ||
        codPhraseGroupA.some(p => t.includes(p)) ||
        (matchesGroup(words, codGroupA) && matchesGroup(words, codGroupB));

    if (isCOD) {
        // A real catalog category can itself be COD-branded (e.g. "COD T-Shirts") — route those
        // to SEARCH so the customer sees the actual products instead of a blanket "not available".
        if (matchesCodCatalogCategory(t, products)) {
            return { type: 'SEARCH', query: t };
        }
        return { type: 'FAQ', reply: COD_NOT_AVAILABLE_REPLY };
    }

    // ─── ONLINE_PAYMENT_INFO: pure online-payment-method question (no "cash"/COD context) ───
    // The customer is asking how to pay online / mentioning a payment method we DO accept — give
    // them the website link instead of the COD "not available" reply. Never matches a bare
    // "payment" or "pay" on its own, so a "payment failed" complaint (handled above) or unrelated
    // "pay panna"/checkout chatter isn't misread as this.
    const onlinePaymentInfoPhrases = ['gpay', 'google pay', 'online payment', 'how to pay', 'payment method', 'upi'];
    if (onlinePaymentInfoPhrases.some(p => t.includes(p))) {
        return { type: 'FAQ', reply: ONLINE_PAYMENT_INFO_REPLY };
    }

    // ─── SHIPPING CHARGES Combination Match ───
    const shipChargeGroupA = ['charge', 'charges', 'rate', 'fee', 'fees', 'amount', 'cost', 'price', 'evlo', 'evvalavu', 'how much', 'cash', 'kasu', 'kaasu', 'rupees', 'rs'];
    const shipChargeGroupB = ['ship', 'delivery', 'delei', 'delci', 'delve', 'delvi', 'dlvr', 'courier', 'post', 'parcel'];
    const isShippingCharge = (matchesGroup(words, shipChargeGroupA) && matchesGroup(words, shipChargeGroupB)) ||
        t.includes('shipping fee') || t.includes('delivery amount') || t.includes('shipping amount');

    if (isShippingCharge) {
        return { type: 'FAQ', reply: DELIVERY_CHARGE_SUPPORT_REPLY };
    }

    // ─── RETURN / EXCHANGE / REFUND Match ───
    const returnKeywords = ['return', 'exchange', 'refund', 'replace', 'maatunga', 'maatuga', 'size match', 'wrong size', 'size wrong', 'size issue', 'size change', 'change size', 'damage', 'torn', 'defect', 'stain', 'hole', 'quality', 'bad quality'];
    if (returnKeywords.some(k => t.includes(k))) {
        if (t.includes('size match') || t.includes('size wrong') || t.includes('wrong size') || t.includes('size poda')) {
            return { type: 'FAQ', reply: '📌 Having size issues?\n\nWe offer a 7-day exchange. Please share your Order ID and a photo of the product.' };
        }
        if (t.includes('refund')) {
            return { type: 'FAQ', reply: '💰 For refunds, please share your Order ID. We will verify and process your refund within 3-5 working days.' };
        }
        if (t.includes('damage') || t.includes('torn') || t.includes('defect') || t.includes('hole') || t.includes('stain')) {
            return { type: 'FAQ', reply: '📸 Please send your Order ID and a photo of the product. We will verify and arrange an exchange for you. 😊' };
        }
        return { type: 'FAQ', reply: '✅ 7-day return and exchange is available. Please share your Order ID and a photo of the product.' };
    }

    // ─── PAYMENT METHODS Match ───
    const paymentKeywords = ['payment', 'pay', 'gpay', 'upi', 'google pay', 'googlepay', 'phonepe', 'phone pay', 'bank transfer', 'account number', 'upi id', 'gpay number', 'screenshot', 'pay panna', 'gpay details'];
    if (paymentKeywords.some(k => t.includes(k))) {
        return { type: 'FAQ', reply: '💳 Payment Details:\n\nGPay / UPI: yourupi@okaxis\n\nPlease share a screenshot once the payment is completed. 😊' };
    }

    // ─── DISCOUNT / OFFERS Match ───
    const discountKeywords = ['discount', 'offer', 'sale', 'coupon', 'rate kam', 'cheap', 'kammiya', 'kammi', 'price drop', 'less price', 'best price'];
    if (discountKeywords.some(k => t.includes(k))) {
        return { type: 'FAQ', reply: 'We offer fixed pricing as our products are already at the best possible price. Thank you for understanding! 😊🔥' };
    }

    // 4. GREETING Intent — pure/standalone greetings only (English, Tanglish, Tamil), optionally
    // followed by an address term (sir/bro/anna/madam/boss/sami) and/or a 🙏/👋 emoji. Matched
    // against the WHOLE message (^...$), so a greeting attached to a real request — e.g. "Hi, do
    // you have plain shirts?" — never matches here and instead falls through to the SEARCH/FAQ
    // checks below, which take priority.
    if (GREETING_REGEX.test(t)) {
        return { type: 'GREETING' };
    }

    // 5. Category vs Search Intent
    // T-Shirts must be checked before Shirts: "t-shirts" contains a word boundary right after the
    // hyphen, so the \bShirt(s)?\b regex below would otherwise match it and misclassify as Shirts.
    //
    // Any mention of a parent-category word — including typing a category/subcategory name
    // verbatim, e.g. "Casual Shirts", "Plain Shirts", "Track Pant" — always routes to SEARCH.
    // There used to be a CATEGORY branch here that diverted short/plain-named text into the old
    // "select a subcategory" menu (AWAITING_SUBCATEGORY_SELECTION), which produced inconsistent
    // behavior: "plain shirt" went through search-cards but "Plain Shirts" (an exact match) hit
    // the old menu. Free text is never a menu selection — only a numeric reply while a menu is
    // actively awaiting one (handled separately, by session.state, not here) or a recognized
    // command (greeting/menu, handled earlier above) should skip the search flow. The "Shop Now"
    // button's flat category list + numeric browsing (SHOP_MORE / AWAITING_SUBCATEGORY_SELECTION)
    // is untouched — it's a different intent type, not reachable through this branch.
    const parentCategories = ['New Arrivals', 'T-Shirts', 'Shirts', 'Shorts', 'Pants'];
    let foundCategory = null;
    if (/\bt[-_\s]*shirts?\b/i.test(t) || /\btshirt(s)?\b/i.test(t) || t.includes('high neck')) {
        foundCategory = 'T-Shirts';
    } else {
        foundCategory = parentCategories.find(cat => {
            if (cat === 'T-Shirts') return false;
            const catSingular = cat.endsWith('s') ? cat.slice(0, -1) : cat;
            const regex = new RegExp(`\\b${catSingular}(s)?\\b`, 'i');
            return regex.test(t);
        });
    }
    // Jeans are grouped under Pants; Shorts has its own parent (see parentCategories above)
    if (!foundCategory && /\bjean(s)?\b/i.test(t)) {
        foundCategory = 'Pants';
    }
    if (!foundCategory && (/\bhood(y|ies|ie)?\b/i.test(t) || t.includes('hood'))) {
        foundCategory = 'Hoodies';
    }
    if (!foundCategory && /\bboot\s*cut(s)?\b/i.test(t)) {
        foundCategory = 'Pants';
    }

    if (foundCategory) {
        return { type: 'SEARCH', query: t };
    }

    // ─── INTENT 3: General Collection Request ───
    // Checked AFTER the parent-category check above (so "shirts collection" already returned
    // SEARCH for the Shirts category and never reaches here) but BEFORE the generic search
    // keywords/catalog fallback below, so a categoryless "send me collections" / "collections"
    // gets the generic "we have lots of collections" reply instead of an empty/low-confidence
    // search attempt.
    const collectionRequestPhrases = [
        'send me collections', 'collections', 'show collections', 'show me your products',
        'send products', 'what do you have', 'full collection', 'your collection',
        'products kaattunga', 'collection anuppunga', 'send me your catalog'
    ];
    if (collectionRequestPhrases.some(p => t.includes(p))) {
        return { type: 'FAQ', reply: GENERAL_COLLECTION_REPLY };
    }

    // ─── INTENT 1: Size / Quantity Availability ───
    // Also checked only once no parent-category word matched above, so a real product query
    // like "plain shirt cream" or "XL plain shirt" is untouched and still resolves to SEARCH.
    // Placed BEFORE the generic search keywords below ('blue', 'black', etc. are color words in
    // that list) because a message like "XL Two tshirts blue and black" is a size/qty/color
    // availability check with no specific product named, not a color-based product search.
    // Skipped while the session is mid-flow actually collecting a size/qty for a specific pending
    // product (e.g. the customer typed "XL" or "40" as their real answer to "what size?") — that
    // free-text reply must reach the existing AWAITING_SIZE_SELECTION/AWAITING_PRODUCT_SIZE/
    // AWAITING_PRODUCT_QTY/AWAITING_CART_CONFIRM handling further down, not this generic FAQ.
    const inStructuredSizeQtyFlow = session && SIZE_QTY_STRUCTURED_STATES.includes(session.state);
    if (!inStructuredSizeQtyFlow && isSizeQtyAvailabilityQuery(t)) {
        return { type: 'FAQ', reply: SIZE_QTY_AVAILABLE_REPLY };
    }

    // ─── INTENT 2: Stock-out / Website Complaint ───
    // A complaint that EVERYTHING on the site looks unavailable, not a question about one
    // product's stock — checked only once no parent-category word matched above, so a real
    // product query that genuinely has no stock (e.g. "Korean shirt iruka") still falls through
    // to the normal SEARCH/not-found handling instead of being treated as a site-wide complaint.
    // This is a complaint we can't auto-resolve, so it routes straight to the human team.
    const stockOutComplaintPhrases = [
        'all stockout', 'all stock out', 'everything out of stock', 'all out of stock',
        'ellam stock out', 'ellame stock out', 'stock out aaguthu', 'website la stock illa',
        'everything showing out of stock', 'no stock', 'all sold out', 'stock illa',
        'out of stock kaattuthu'
    ];
    if (stockOutComplaintPhrases.some(p => t.includes(p))) {
        return { type: 'FAQ', reply: STOCK_OUT_COMPLAINT_REPLY };
    }

    const searchKeywords = ['party', 'partywear', 'hoody', 'hoodie', 'hoodies', 'printed', 'linen', 'lenin', 'korean', 'cotton', 'cargo', 'acid', 'zipper', 'stripe', 'stripes', 'sleeveless', 'black', 'white', 'green', 'blue', 'red', 'under', 'below', 'budget', 'bootcut', 'boot cut', 'brush'];
    if (searchKeywords.some(kw => t.includes(kw))) {
        return { type: 'SEARCH', query: t };
    }

    // Catalog-driven fallback for the two checks above — those only know a fixed 5-category list
    // plus a dozen hardcoded keywords, so a real subcategory name with no parent-category word in
    // it (e.g. "polo fit cream" for the "Polo Fit Pant" category) fell all the way through to
    // UNKNOWN instead of SEARCH. This checks the actual catalog instead of a hardcoded list.
    if (looksLikeProductQuery(t, products)) {
        return { type: 'SEARCH', query: t };
    }

    // ─── THANK YOU Acknowledgment ───
    // Checked last, right before the UNKNOWN fallback, so a plain "thanks"/"tq"/"nandri" gets a
    // warm acknowledgment instead of the generic "Sorry, I didn't quite get that!" — cheap keyword
    // match on word boundaries, no AI call needed for something this simple.
    const thankYouKeywords = ['tq', 'thank', 'thanks', 'thanku', 'thankyou', 'thnku', 'thnx', 'thx', 'tnx', 'nandri', 'nanri', 'நன்றி'];
    if (words.some(w => thankYouKeywords.includes(w))) {
        return { type: 'THANKS' };
    }

    // ─── ACKNOWLEDGMENT Intent ───
    // Checked last, right before the UNKNOWN fallback, so a pure "Ok sir"/"Sure"/"Visit directly"
    // gets a short acknowledgment instead of the generic "Sorry, I didn't quite get that!".
    // ACK_REGEX is anchored ^...$ (same approach as GREETING_REGEX above) so it only fires when
    // the ENTIRE message is the acknowledgment — "Ok I want plain shirt" still falls through to
    // SEARCH since "i want plain shirt" isn't a recognized suffix/emoji.
    // Skipped while the session is mid-flow at an active decision point (cart/order confirm,
    // more-items, etc.) where the SAME words ("ok"/"yes") must progress that specific decision —
    // those are handled by the state-specific handlers further down in handleSalesAssistantJS,
    // never here. Reuses ACTIVE_DECISION_STATES since it already enumerates exactly those
    // decision states (declared earlier in this file).
    const inActiveDecisionState = session && ACTIVE_DECISION_STATES.has(session.state);
    if (!inActiveDecisionState && ACK_REGEX.test(t)) {
        return { type: 'ACKNOWLEDGMENT' };
    }

    return { type: 'UNKNOWN' };
}

function matchParentCategory(text, parentCategories) {
    const t = text.toLowerCase().trim();
    // T-Shirts keys must come before the plain 'shirt'/'shirts' keys: t.includes('shirt') is true
    // for "t-shirts" too, so checking 'shirt' first would misclassify T-Shirts input as Shirts.
    const mappings = {
        'hoody': 'Hoodies',
        'hoodie': 'Hoodies',
        'hoodies': 'Hoodies',
        'new arrival': 'New Arrivals',
        'new arrivals': 'New Arrivals',
        'tshirt': 'T-Shirts',
        'tshirts': 'T-Shirts',
        't-shirt': 'T-Shirts',
        't-shirts': 'T-Shirts',
        'brush cotton shirt': 'Shirts',
        'brush cotton shirts': 'Shirts',
        'brush cotton': 'Shirts',
        'brush': 'Shirts',
        'shirt': 'Shirts',
        'shirts': 'Shirts',
        'pant': 'Pants',
        'pants': 'Pants',
        'phant': 'Pants',
        'phants': 'Pants',
        'bootcut': 'Pants',
        'boot cut': 'Pants',
        'bootcut pant': 'Pants',
        'bootcut pants': 'Pants',
        'boot cut pant': 'Pants',
        'boot cut pants': 'Pants',
        'jeans': 'Pants',
        'jean': 'Pants',
        'shorts': 'Shorts',
        'short': 'Shorts'
    };

    for (const key of Object.keys(mappings)) {
        if (t.includes(key)) {
            const matchedName = mappings[key];
            if (parentCategories.includes(matchedName)) {
                return matchedName;
            }
        }
    }
    return parentCategories.find(cat => t.includes(cat.toLowerCase()));
}

function withInlineCancelSection(sections) {
    const normalizedSections = (sections || []).map(section => ({
        ...section,
        rows: Array.isArray(section.rows) ? [...section.rows] : []
    }));
    const hasCancel = normalizedSections.some(section =>
        section.rows.some(row => row.id === 'cancel_shopping')
    );

    if (!hasCancel) {
        // Count total rows across all sections
        const totalRows = normalizedSections.reduce((sum, s) => sum + s.rows.length, 0);
        if (totalRows < 10) {
            normalizedSections.push({
                title: "Actions",
                rows: [
                    {
                        id: 'cancel_shopping',
                        title: '❌ Cancel',
                        description: 'Stop shopping for now'
                    }
                ]
            });
        } else {
            // Trim last section to make room for cancel
            const lastSection = normalizedSections[normalizedSections.length - 1];
            lastSection.rows = lastSection.rows.slice(0, lastSection.rows.length - 1);
            normalizedSections.push({
                title: "Actions",
                rows: [
                    {
                        id: 'cancel_shopping',
                        title: '❌ Cancel',
                        description: 'Stop shopping for now'
                    }
                ]
            });
        }
    }

    return normalizedSections;
}

function makeSubcategoriesListResponse(subs, subcategoryCounts, selectedParent) {
    const parentUrl = CATEGORY_LINKS[Object.keys(CATEGORY_LINKS).find(k => CATEGORY_LINKS[k].name === selectedParent || CATEGORY_LINKS[k].label === (selectedParent || '').toLowerCase())]?.url || getCategoryUrl(selectedParent);
    const body = `*${selectedParent}*:\n\nPlease select a subcategory below 👇\n(All ${selectedParent}: ${parentUrl})`;
    const buttonText = "Select Subcategory";
    const sections = withInlineCancelSection([
        {
            title: "Subcategories",
            rows: subs.slice(0, 9).map((sub, sIdx) => {
                const capSub = sub.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
                return {
                    id: String(sIdx + 1),
                    title: capSub.substring(0, 24),
                    description: `${subcategoryCounts[sub]} items available`
                };
            })
        }
    ]);
    return {
        sendList: { body, buttonText, sections },
        sendImages: [],
        listContext: { type: 'subcategories', data: subs, selectedParentCategory: selectedParent }
    };
}

async function showCartSummaryWithCrossSell(session, products) {
    let cartSummary = `🛒 *Your Cart Summary:*\n\n`;
    let totalQty = 0;
    let totalAmount = 0;

    const cart = session.cart || [];
    cart.forEach((item, i) => {
        const itemTotal = Number(item.price) * (item.qty || 1);
        cartSummary += `${i + 1}. ${item.color ? item.color + ' ' : ''}${item.product || item.name} (${item.size}) - Qty: ${item.qty || 1} - ₹${itemTotal}\n`;
        totalQty += (item.qty || 1);
        totalAmount += itemTotal;
    });
    cartSummary += `\n📦 *Total Quantity:* ${totalQty}`;
    cartSummary += `\n💰 *Total Amount:* ₹${totalAmount}\n\n`;

    if (session.crossSellShown || session.cartCrossSellShown) {
        session.state = "AWAITING_CART_SUMMARY_DECISION";
        session.crossSellOptionAvailable = false;
        return {
            sendButtons: {
                body: cartSummary + `What would you like to do next?`,
                buttons: [
                    { id: 'shop_more', title: '🛍️ Shop More' },
                    { id: 'continue_checkout', title: '🛒 Checkout' },
                    { id: 'cancel_order', title: '❌ Cancel' }
                ]
            },
            sendImages: []
        };
    }

    let bodyText = cartSummary + `🔥 *Matching Offers Available!*\n`;

    let promoCategory = 'Pants';
    let offerLabel = 'Matching Styles';
    let related = [];
    if (cart.length > 0) {
        const lastItem = cart[cart.length - 1];
        const matchedProduct = products.find(p => String(p.id) === String(lastItem.id))
            || products.find(p => p.name === lastItem.name)
            || products.find(p => p.name === lastItem.product);
        if (matchedProduct) {
            const excludedIds = cart.map(item => item.id);
            const offer = getCrossSellOffer(matchedProduct, products, excludedIds);
            if (offer) {
                promoCategory = offer.promoCategory;
                offerLabel = offer.offerLabel;
                related = offer.candidates;
            }
        }
    }

    if (related.length === 0) {
        session.state = "AWAITING_CART_SUMMARY_DECISION";
        session.crossSellOptionAvailable = false;
        return {
            sendButtons: {
                body: cartSummary + `What would you like to do next?`,
                buttons: [
                    { id: 'shop_more', title: '🛍️ Shop More' },
                    { id: 'continue_checkout', title: '🛒 Checkout' },
                    { id: 'cancel_order', title: '❌ Cancel' }
                ]
            },
            sendImages: []
        };
    }

    bodyText += `We have special deals on matching *${promoCategory}* matching your selection. Tap "Shop ${promoCategory}" to view and buy them! 👇`;

    const promoCandidates = related.slice(0, 2);
    let collageUrl = null;
    if (promoCandidates.length >= 2) {
        collageUrl = await createRecommendationCollage(promoCandidates[0], promoCandidates[1], 1, products);
    } else if (promoCandidates.length === 1) {
        collageUrl = getProductImageUri(promoCandidates[0], products);
    }

    session.state = "AWAITING_CART_SUMMARY_DECISION";
    session.crossSellPromoCategory = promoCategory;
    session.crossSellOfferLabel = offerLabel;
    session.crossSellProductIds = related.slice(0, 20).map(p => p.id);
    session.crossSellOptionAvailable = true;
    session.cartCrossSellShown = true;

    const shopBtnLabel = `🛍️ Shop ${promoCategory}`;

    return {
        sendButtons: {
            body: bodyText,
            buttons: [
                { id: 'view_matches', title: shopBtnLabel },
                { id: 'continue_checkout', title: '🛒 Checkout' },
                { id: 'cancel_order', title: '❌ Cancel' }
            ]
        },
        sendImages: collageUrl ? [{ url: collageUrl, caption: `Matching ${promoCategory} Deals` }] : []
    };
}

async function getStatePrompt(session, products) {
    switch (session.state) {
        case "AWAITING_SUBCATEGORY_SELECTION": {
            const subs = session.subCategories || [];
            if (session.selectedParentCategory) {
                const subcategoryCounts = {};
                products.forEach(p => {
                    if (Number(p.stock) > 0 && subs.includes(p.category)) {
                        subcategoryCounts[p.category] = (subcategoryCounts[p.category] || 0) + 1;
                    }
                });
                return makeSubcategoriesListResponse(subs, subcategoryCounts, session.selectedParentCategory);
            }
            return goToTopCategoryMenu(session, products);
        }
        case "AWAITING_MODEL_SELECTION": {
            const selectedSub = session.selectedSubCategory;
            const emoji = getCategoryEmoji(session.selectedParentCategory || '');
            const capSub = selectedSub ? selectedSub.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ') : 'Products';

            let replyText = `${emoji} *${capSub}:*\n\n`;
            session.searchProducts.forEach((p, pIdx) => {
                let displayName = p.name;
                if (p.color && !displayName.toLowerCase().includes(p.color.toLowerCase())) {
                    displayName = `${p.color} ${displayName}`;
                }
                replyText += `*${pIdx + 1}.* ${displayName}\n`;
                replyText += `   💰 ₹${p.price}  |  📦 Stock: ${p.stock}\n\n`;
            });
            replyText += `Please reply with the product number.`;

            return {
                replyText,
                sendImages: [],
                listContext: { type: 'products', data: session.searchProducts, selectedSubCategory: selectedSub, selectedParentCategory: session.selectedParentCategory }
            };
        }
        case "AWAITING_SIZE_SELECTION": {
            const product = session.pendingProduct;
            if (!product) return { replyText: "Please select a category to start shopping.", sendImages: [] };
            const sizeList = (Array.isArray(product.sizes)
                ? product.sizes
                : String(product.sizes).split(',').map(s => s.trim())
            ).filter(Boolean);
            const sizesText = sizeList.map(s => `* ${s.toUpperCase()}`).join('\n');
            const replyText = `${product.color ? product.color + ' ' : ''}${product.name}\n💰 ₹${product.price}\n📦 Stock: ${product.stock} pcs\n\n📐 Available Sizes:\n${sizesText}\n\nPlease select your preferred size.`;

            return {
                replyText,
                sendImages: [{ url: getProductImageUri(product, products), caption: product.name }],
                pendingProduct: product
            };
        }
        case "AWAITING_RECOMMENDATION_CHOICE": {
            return await prepareRecommendationResponse(session, products);
        }
        case "AWAITING_CART_CONFIRM": {
            const product = session.pendingProduct;
            if (!product) return { replyText: "Please select a category to start shopping.", sendImages: [] };
            return {
                sendButtons: {
                    body: `✅ ${product.name} - ${session.selectedSize}\n\nWould you like to add this item to your cart?`,
                    buttons: [
                        { id: 'yes', title: '✅ YES' },
                        { id: 'no', title: '❌ NO' }
                    ]
                },
                sendImages: []
            };
        }
        case "AWAITING_POST_ADD_TO_CART_DECISION": {
            return {
                sendButtons: {
                    body: `✅ *Item added to cart.*\n\nWhat would you like to do next?`,
                    buttons: [
                        { id: 'choose_same_cat', title: '🔄 Same Category' },
                        { id: 'continue_diff_cat', title: '🛍️ Other Category' },
                        { id: 'cart_summary', title: '🛒 Checkout' }
                    ]
                },
                sendImages: []
            };
        }
        case "AWAITING_CART_SUMMARY_DECISION": {
            return await showCartSummaryWithCrossSell(session, products);
        }
        case "AWAITING_MORE_ITEMS": {
            return {
                sendButtons: {
                    body: `Would you like to continue shopping?`,
                    buttons: [
                        { id: 'yes', title: '🛍️ YES' },
                        { id: 'no_checkout', title: '🛒 NO - Checkout' }
                    ]
                },
                sendImages: []
            };
        }
        case "AWAITING_PENDING_CART_DECISION": {
            let cartSummary = `🛒 *Pending Items in Cart:*\n\n`;
            session.cart.forEach((item, i) => {
                cartSummary += `${i + 1}. ${item.color ? item.color + ' ' : ''}${item.product || item.name} (${item.size}) - Qty: ${item.qty || 1} - ₹${Number(item.price) * (item.qty || 1)}\n`;
            });
            const cartTotal = session.cart.reduce((sum, item) => sum + Number(item.price) * (item.qty || 1), 0);
            cartSummary += `\n💰 Total: ₹${cartTotal}\n\n🛒 You have an unfinished order in your cart.\n\nPlease choose an option below:`;
            return {
                sendButtons: {
                    body: cartSummary,
                    buttons: [
                        { id: 'checkout', title: '🛒 CHECKOUT' },
                        { id: 'continue', title: '🛍️ CONTINUE' },
                        { id: 'clear', title: '❌ CLEAR' }
                    ]
                },
                sendImages: []
            };
        }
        case "AWAITING_CHECKOUT_USE_SAVED_ADDRESS": {
            let cartSummary = `🛒 *Your Cart:*\n\n`;
            session.cart.forEach((item, i) => {
                cartSummary += `${i + 1}. ${item.color ? item.color + ' ' : ''}${item.product || item.name} (${item.size}) - Qty: ${item.qty || 1} - ₹${Number(item.price) * (item.qty || 1)}\n`;
            });
            const cartTotal = session.cart.reduce((sum, item) => sum + Number(item.price) * (item.qty || 1), 0);
            cartSummary += `\n💰 Total: ₹${cartTotal}\n\n`;

            return {
                sendButtons: {
                    body: `${cartSummary}We found a saved address from your previous order:\n\n👤 *Name:* ${session.orderDetails?.customerName}\n📞 *Phone:* ${session.orderDetails?.customerPhone}\n🏠 *Address:* ${session.orderDetails?.customerAddress}\n\nWould you like to use this saved address?`,
                    buttons: [
                        { id: 'use_saved_yes', title: '✅ Yes, Use Saved' },
                        { id: 'use_saved_no', title: '✍️ Enter New Address' }
                    ]
                },
                sendImages: []
            };
        }
        case "AWAITING_CHECKOUT_NAME": {
            return {
                sendButtons: {
                    body: "👤 Please enter your *Full Name*:",
                    buttons: [
                        { id: 'cancel_shopping', title: '❌ Cancel' }
                    ]
                },
                sendImages: []
            };
        }
        case "AWAITING_CHECKOUT_PHONE": {
            return {
                sendButtons: {
                    body: `👤 Name: *${session.orderDetails?.customerName || ''}*\n\n📞 Please enter your *Mobile Number* or choose to use your current WhatsApp number:`,
                    buttons: [
                        { id: 'use_current_phone', title: '📱 Use Current Number' }
                    ]
                },
                sendImages: []
            };
        }
        case "AWAITING_CHECKOUT_PINCODE": {
            return {
                sendButtons: {
                    body: "📍 Please enter your 6-digit *Delivery Pincode* (e.g. 642126):",
                    buttons: [
                        { id: 'cancel_shopping', title: '❌ Cancel' }
                    ]
                },
                sendImages: []
            };
        }
        case "AWAITING_CHECKOUT_ADDRESS": {
            return {
                sendButtons: {
                    body: "🏠 Please enter your *Delivery Address* (Door No, Street Name, Area/City):",
                    buttons: [
                        { id: 'cancel_shopping', title: '❌ Cancel' }
                    ]
                },
                sendImages: []
            };
        }
        case "AWAITING_PRODUCT_SIZE": {
            // Reachable here only via indirect callers (e.g. CHECKOUT/FAQ "continue shopping"
            // reminders) re-rendering whatever the customer was last doing — the main flow renders
            // size prompts directly via renderSizePrompt/enqueueProductsForOrdering instead.
            const entry = getMostRecentPending(session, 'AWAITING_PRODUCT_SIZE');
            if (!entry) return { replyText: "Please select a category to start shopping.", sendImages: [] };
            return await renderSizePrompt(entry, null, products);
        }
        case "AWAITING_PRODUCT_QTY": {
            const entry = getMostRecentPending(session, 'AWAITING_PRODUCT_QTY');
            if (!entry) return { replyText: "Please select a category to start shopping.", sendImages: [] };
            return renderQtyPrompt(entry);
        }
        case "AWAITING_ORDER_CONFIRMATION": {
            let summaryText = `🛒 *Order Summary:*\n\n`;
            let total = 0;
            const cartItems = session.cart || [];
            cartItems.forEach(item => {
                const itemTotal = Number(item.price) * (item.qty || 1);
                total += itemTotal;
                summaryText += `• ${item.product || item.name} (${item.size}) - Qty: ${item.qty || 1} - ₹${itemTotal}\n`;
            });
            summaryText += `\n💰 *Total:* ₹${total}\n\n`;
            if (session.orderDetails) {
                summaryText += `👤 *Name:* ${session.orderDetails.customerName}\n`;
                summaryText += `📞 *Phone:* ${session.orderDetails.customerPhone}\n`;
                summaryText += `🏠 *Address:* ${session.orderDetails.customerAddress}\n\n`;
            }
            return {
                replyText: summaryText,
                sendImages: [],
                sendButtons: {
                    body: `Is this information correct?`,
                    buttons: [
                        { id: 'confirm_order_yes', title: '✅ Yes, Place Order' },
                        { id: 'confirm_order_cancel', title: '❌ Cancel' }
                    ]
                }
            };
        }
        default: {
            return goToTopCategoryMenu(session, products);
        }
    }
}

function getShortProductName(p) {
    let name = p.name || '';
    const parenMatch = name.match(/\(([^)]+)\)/);
    if (parenMatch) {
        return parenMatch[1].trim();
    }
    if (p.color && p.color !== 'null' && p.color !== 'undefined') {
        return p.color.trim();
    }
    return name.trim();
}

// Tamil "how to order" steps appended to product replies — most customers messaging the bot
// don't know the website checkout flow, so every specific-product reply teaches it inline.
// Online payment only; we never accept COD, so it's never mentioned here. No step numbers —
// requested removed since the 1️⃣2️⃣3️⃣4️⃣ emoji markers read as clutter next to the product info.
// Parameterized on the button's own label — a reply whose button literally says "Shop Now"
// should tell the customer to click "Shop Now", not the generic "Link" every other reply's
// button (e.g. "View & Buy 🛒") gets called by here.
const buildOrderStepsText = (buttonLabel) =>
    `🛒 *Order போட:*\n${buttonLabel}-ஐ Click பண்ணுங்க\nSize select பண்ணி *Add to Cart*\nமுகவரி + phone number போடுங்க\nOnline payment பண்ணி confirm பண்ணுங்க`;
const ORDER_STEPS_TEXT = buildOrderStepsText('Link');

// Points at the same order-guide video used elsewhere in the bot (see ORDER_GUIDE_VIDEO_URL).
const ORDER_VIDEO_PROMPT = `📹 Order போட இந்த video பாருங்க: ${ORDER_GUIDE_VIDEO_URL}`;

// Builds one cta_url card per matched product — image header (that product's own photo), body
// text (name/color + price), and a "See More" button linking straight to that product's own
// page. Falls back to the product's category page (lib/categoryUrls.js) when a product has no
// permalink (sync gap), logging a warning, so a missing field never sends a broken link. Every
// matched product gets a card in one go — there's no pagination, so there's nothing to page
// through. Order steps + video guide are sent once in the header text rather than repeated on
// every card — with several results, that would mean re-sending the same video link once per
// product.
function buildProductCardsResponse(productsPool, products, queryLabel) {
    const cards = products.map(p => {
        let url = p.permalink ? addWhatsAppUTM(p.permalink) : null;
        if (!url) {
            console.warn(`[ProductCards] Product ${p.id} ("${p.name}") has no permalink — falling back to category URL`);
            url = getCategoryUrl(p.category);
        }

        const colorPrefix = p.color ? `${p.color} ` : '';
        const body = `*${colorPrefix}${p.name}*\n💰 ₹${p.price}`;

        return {
            imageUrl: getProductImageUri(p, productsPool),
            body,
            buttonText: 'See More',
            url
        };
    });

    return {
        replyText: `👔 *${queryLabel}*\n\n${ORDER_STEPS_TEXT}\n\n${ORDER_VIDEO_PROMPT}`,
        sendProductCards: cards,
        sendImages: []
    };
}

// When ctaOptions is passed (only by the subcategory-browsing call sites — enterSubCategoryByIndex
// and the AWAITING_SUBCATEGORY_SELECTION number handler), this sends a representative collage
// preview alongside a single cta_url button to that subcategory's page on supercollections.in.
// Every other caller — search results AND plain category-browsing alike — renders the full match
// list as individual product cards (see buildProductCardsResponse): no pagination, since
// WhatsApp's interactive list message (the old UI this replaced for category-browsing) caps out
// at 10 rows and cards have no such limit.
export async function prepareProductsPageResponse(session, productsPool, queryLabel, ctaOptions = null) {
    const allProducts = session.searchProducts || [];

    if (allProducts.length === 0) {
        return {
            replyText: "No products were found. 😔",
            sendImages: []
        };
    }

    if (!ctaOptions) {
        return buildProductCardsResponse(productsPool, allProducts, queryLabel);
    }

    // Collage is just a visual preview alongside the website link — capped at 9 products since
    // it was never paginated to begin with (ctaOptions never exposed Next/Prev buttons).
    const previewProducts = allProducts.slice(0, 9);

    // Auto-heal missing images: If any preview product has no image, automatically fetch it from its live website permalink
    for (const p of previewProducts) {
        if (!p.imageUri && !p.image_uri && p.permalink) {
            try {
                const liveImg = await fetchProductImageFromPermalink(p.permalink);
                if (liveImg) {
                    p.imageUri = liveImg;
                    p.image_uri = liveImg;
                    supabase.from('products').update({ image_uri: liveImg }).eq('id', p.id).then(() => {}).catch(() => {});
                }
            } catch (_) {}
        }
    }

    console.log('[Collage] Order going into createProductCollage:', previewProducts.map((p, i) => `${i + 1}=${p.color || ''} ${p.name}`.trim()));
    // Include the ordered product IDs AND each product's own image URL in the cache key — IDs
    // alone caught an order drift, but a store owner correcting a wrong/duplicated photo on an
    // existing product (same ID, new image) left the key unchanged, so the stale collage with
    // the old wrong photo kept being served from cache forever (see Bug: two Popcorn Track Pant
    // colours sharing one photo — fixing it in WooCommerce didn't fix the collage until this).
    const orderSignature = crypto.createHash('md5')
        .update(previewProducts.map(p => `${p.id}:${p.imageUri || p.image_uri || ''}`).join(','))
        .digest('hex').substring(0, 12);
    // COLLAGE_CACHE_VERSION is prefixed into the key so changing how createProductCollage()
    // renders (e.g. removing the number badges) automatically invalidates every previously
    // cached row instead of silently keeping stale-looking collages alive — bump this
    // whenever the visual output of that function changes again. Old rows under the
    // previous prefix just become unreachable dead rows; no manual cache-clearing needed.
    const COLLAGE_CACHE_VERSION = 'v2';
    const subCatKey = (session.selectedSubCategory || ctaOptions?.subCategoryDisplayName || '').toLowerCase().replace(/[\s\/-]+/g, '_');
    const cacheKey = COLLAGE_CACHE_VERSION + '_' + subCatKey + '_preview_' + orderSignature;
    let collageUrl = null;

    // If there is only 1 preview product, use its high-resolution original product image directly
    // instead of generating a 330x330 downscaled single-box collage
    if (previewProducts.length === 1 && (previewProducts[0].imageUri || previewProducts[0].image_uri)) {
        collageUrl = previewProducts[0].imageUri || previewProducts[0].image_uri;
        console.log(`[Collage] Single product preview, using direct image: ${collageUrl}`);
    }

    // 1. Check exact cache key (matches current set of products)
    if (!collageUrl && subCatKey) {
        const { data: cachedCollage } = await supabase
            .from('collage_cache')
            .select('collage_url')
            .eq('cache_key', cacheKey)
            .maybeSingle();

        if (cachedCollage?.collage_url) {
            console.log(`[Collage] Exact Cache HIT: ${cachedCollage.collage_url}`);
            collageUrl = cachedCollage.collage_url;
        }
    }

    // 2. If no exact match (new products added), generate dynamically with fast timeout
    if (!collageUrl) {
        console.log(`[Collage] Cache MISS for ${cacheKey}, generating live...`);
        try {
            collageUrl = await createProductCollage(previewProducts, 1, productsPool, true);
        } catch (genErr) {
            console.warn('[Collage] Live generation error:', genErr.message);
        }

        if (collageUrl) {
            // Save to cache asynchronously so we never block WhatsApp reply
            const keysToSave = [
                cacheKey,
                `${COLLAGE_CACHE_VERSION}_${subCatKey}_preview`,
                `${COLLAGE_CACHE_VERSION}_${subCatKey}`
            ];
            for (const k of keysToSave) {
                supabase.from('collage_cache')
                    .upsert({ cache_key: k, collage_url: collageUrl }, { onConflict: 'cache_key' })
                    .then(() => {}).catch(() => {});
            }
        } else if (subCatKey) {
            // 3. Fallback: check if ANY prior cached collage exists for this category in cache
            const { data: fallbackCollage } = await supabase
                .from('collage_cache')
                .select('collage_url')
                .ilike('cache_key', `%${subCatKey}%`)
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle();

            if (fallbackCollage?.collage_url) {
                console.log(`[Collage] Using prior category collage fallback: ${fallbackCollage.collage_url}`);
                collageUrl = fallbackCollage.collage_url;
            } else if (previewProducts[0]?.imageUri || previewProducts[0]?.image_uri) {
                // 4. Last resort: use the single sample image of the first product
                collageUrl = previewProducts[0].imageUri || previewProducts[0].image_uri;
            }
        }
    }

    const displayName = ctaOptions.subCategoryDisplayName;
    const url = getCategoryUrl(session.selectedSubCategory || displayName);
    let buttonText = `Shop ${displayName}`;
    if (displayName.toLowerCase().includes('track')) buttonText = 'Shop Track Pants';
    else if (buttonText.length > 20) buttonText = 'Shop Now';

    return {
        sendImages: collageUrl ? [{ url: collageUrl, caption: displayName }] : [],
        sendCtaUrl: {
            body: `${displayName}\n\n${buildOrderStepsText(buttonText)}\n\n${ORDER_VIDEO_PROMPT}`,
            buttonText,
            url
        }
    };
}

// Static FAQ-style replies for the "Order Help" submenu (placeholders — wording to be customized later).
async function handleOrderHelpChoice(choice, customerPhone) {
    const followUp = "\n\nNeed more help? Reply 4 to talk to our team, or type 'menu' to go back to shopping.";

    switch (choice) {
        case '1':
            console.log('[OrderHelp] Order Status FAQ sent to', customerPhone);
            return {
                replyText: `📦 *Order Status*\n\nPlease share your Order ID and we'll check the latest status for you.${followUp}`,
                sendImages: []
            };
        case '2':
            console.log('[OrderHelp] Returns & Exchange FAQ sent to', customerPhone);
            return {
                replyText: `🔄 *Returns & Exchange*\n\nWe offer a 7-day return and exchange policy. Please share your Order ID and a photo of the product to start the process.${followUp}`,
                sendImages: []
            };
        case '3':
            console.log('[OrderHelp] Delivery Time FAQ sent to', customerPhone);
            return {
                replyText: `🚚 *Delivery Time*\n\nOrders are usually delivered within 7 working days.${followUp}`,
                sendImages: []
            };
        case '4': {
            console.log('[OrderHelp] Talk to team — contact number sent to', customerPhone);
            const contactNumber = process.env.STORE_CONTACT_NUMBER || '+91-XXXXXXXXXX';
            return {
                replyText: `🙋 Our team will assist you! Contact us directly here: ${contactNumber}`,
                sendImages: []
            };
        }
        default:
            return {
                replyText: "⚠️ Please reply with a number between 1 and 4.",
                sendImages: []
            };
    }
}

// Common shirt/pant colors recognized in free-text product queries (see SEARCH case below) —
// distinguishes a generic category mention ("plain shirt iruka") from a specific color/variant
// request ("plain shirt cream") so the right reply (category page vs. exact product page) goes out.
// Exported for lib/intents.js's colour-context matcher (matchColorQuery), which reuses the exact
// same colour vocabulary for its "message is just a colour" guard.
export const COLOR_KEYWORDS = ['cream', 'white', 'black', 'blue', 'navy', 'grey', 'gray', 'maroon', 'green',
    'beige', 'pink', 'yellow', 'red', 'orange', 'brown', 'purple', 'mustard', 'khaki', 'wine', 'olive'];

// Two/three-word colour names COLOR_KEYWORDS can't represent on its own (it's single words only) —
// without this, "Navy Blue" only registers as the bare word "blue", and "Sage Green"/"Olive Green"
// both collapse to the same ambiguous "green", unable to tell the two shades apart. Checked against
// the cleaned query STRING (before word-splitting) so the whole phrase — not just its last word —
// becomes the colorTerm in the SEARCH case below.
export const COMPOUND_COLOR_KEYWORDS = [
    'navy blue', 'royal blue', 'light blue', 'teal blue', 'sky blue',
    'sage green', 'olive green', 'dark olive green', 'mint green', 'light green', 'forest green',
    'dusty rose', 'dusty pink', 'light pink', 'deep teal', 'dark brown',
    'dark grey', 'light steel grey', 'light grey', 'charcoal grey'
];

// Extracts the colour token WooCommerce's own product-title convention puts in parentheses (e.g.
// "Premium Cotton Pant (Navy Blue)" -> "navy blue"). This is the authoritative colour for a
// listing: these per-colour products never populate the structured p.color column (color sync gap),
// and some titles carry a stray leftover colour word OUTSIDE the parens too (e.g. "Premium Cotton
// Pant Grey (Navy Blue)" is actually Navy Blue, not Grey) — a plain full-name substring search
// can't tell those apart, but the parenthesised segment always names the real variant. Exported for
// lib/intents.js's colour-context matcher, which needs the exact same authoritative-colour lookup.
export function extractParenColor(name) {
    const match = (name || '').match(/\(([^)]+)\)/);
    return match ? match[1].toLowerCase().trim() : null;
}

// Size/quantity words a customer tacks onto a search query (e.g. "stripe t shirts xl size") —
// these never describe a category/pattern/color, so the SEARCH case strips them out of
// queryWords before scoreCategoryMatches runs; without this, "xl"/"size" don't match anything in
// the catalog and would get flagged as a missing-product signal via hasUnmatchedTerm, wrongly
// triggering the out-of-stock reply for an otherwise perfectly findable item.
const SIZE_KEYWORDS = new Set(['xs', 's', 'm', 'l', 'xl', 'xxl', 'xxxl', '2xl', '3xl', '4xl',
    'size', 'sizes', 'saiz']);

// Generic product-type words — describe WHAT KIND of garment, not which specific
// category/pattern/color. See the cross-group conflict check in the SEARCH case below:
// AND-requiring one of these on the same product as a specific style word (e.g. "stripe") used to
// either let a coincidental match on an unrelated category win (e.g. "Brand T Shirt"), or — after
// an earlier fix — silently drop the generic word and show whichever OTHER top-level group the
// pattern happens to exist in (e.g. "Stripes Shirts", under "Shirts" — a different group than the
// "T-Shirts" the customer explicitly named). Neither is right: when the customer explicitly names
// a group via one of these words, a pattern that doesn't exist in THAT group should never be
// silently redirected into a different one.
const GENERIC_PRODUCT_WORDS = new Set(['shirt', 'shirts', 'tshirt', 'tshirts', 'pant', 'pants', 'short', 'shorts', 'trouser', 'track']);

// Maps a generic product-type term to the parent category group the customer explicitly named by
// using it — e.g. "tshirt" unambiguously means the T-Shirts group specifically, not generic
// "Shirts". Used only by the cross-group conflict check below.
const GENERIC_TERM_TO_PARENT = {
    shirt: 'Shirts', shirts: 'Shirts',
    tshirt: 'T-Shirts', tshirts: 'T-Shirts',
    pant: 'Pants', pants: 'Pants', trouser: 'Pants',
    track: 'Track Pants',
    short: 'Shorts', shorts: 'Shorts'
};

// Display emoji/name per parent group for the cross-group conflict reply. "Shirts" gets a
// "(formal)" suffix specifically because that's the exact ambiguity this reply exists to resolve —
// customers say "shirt" colloquially for either Shirts or T-Shirts.
const PARENT_GROUP_DISPLAY = {
    'Shirts': { emoji: '🎨', name: 'Shirts (formal)' },
    'T-Shirts': { emoji: '👕', name: 'T-Shirts' },
    'Pants': { emoji: '👖', name: 'Pants' },
    'Shorts': { emoji: '🩳', name: 'Shorts' }
};

// A handful of style/pattern words need their adjective form spelled out for the reply text
// ("stripe" -> "Striped"); everything else not listed here is already adjective-shaped (plain,
// printed, cotton, polo, casual, checked, ...) and just needs capitalizing.
const PATTERN_DISPLAY_NAME = { stripe: 'Striped', stripes: 'Striped' };

// Built when a specific style/pattern term (e.g. "stripe") doesn't exist within the group the
// customer explicitly named (e.g. "T-Shirts"), but DOES exist in a different group (e.g.
// "Shirts") — see the SEARCH case's cross-group conflict check. Names both: where the pattern
// actually exists, and the general group the customer originally asked about.
function buildCrossGroupConflictReply(specificTerms, actualCategory, requestedParent) {
    const patternDisplay = specificTerms
        .map(t => PATTERN_DISPLAY_NAME[t] || (t.charAt(0).toUpperCase() + t.slice(1)))
        .join(' ');
    const actualParent = getParentCategory(actualCategory);
    const actualLabel = actualParent === 'Shirts' ? `${actualCategory} (formal)` : actualCategory;
    const requestedDisplay = PARENT_GROUP_DISPLAY[requestedParent] || { emoji: '🛍️', name: requestedParent };

    const replyText = `😔 Sorry, we don't have ${patternDisplay} ${requestedDisplay.name.replace(' (formal)', '')} currently.\n\n` +
        `But we do have:\n` +
        `🎨 ${actualLabel} 👉 ${getCategoryUrl(actualCategory)}\n` +
        `${requestedDisplay.emoji} ${requestedDisplay.name.replace(' (formal)', '')} collection 👉 ${getCategoryUrl(requestedParent)}\n\n` +
        `Check these out, might find something you like! 😊`;

    return { replyText, sendImages: [] };
}

// Product Availability Check, Scenario B (exact category + color match) — replies with that one
// product's own image/price and a button straight to its own page. Returned as a declarative
// reply object (sendProductCards) so the existing dispatcher sends it via sendProductCtaCard,
// the same cta_url path every other product card already goes through. Exported for
// lib/intents.js's colour-context matcher (matchColorQuery) so a category-scoped colour match gets
// the exact same reply formatting as every other specific-product reply, with no duplication.
export function buildSpecificProductReply(product, productsPool, options = {}) {
    const colorPrefix = product.color ? `${product.color} ` : '';
    let url = options.url || (product.permalink ? addWhatsAppUTM(product.permalink) : null);
    if (!url) {
        console.warn(`[ProductAvailability] Product ${product.id} ("${product.name}") has no permalink — falling back to category URL`);
        url = getCategoryUrl(product.category);
    }
    const title = options.title || `*${colorPrefix}${product.name}*`;
    const body = `${title}\n💰 ₹${product.price}\n\n${ORDER_STEPS_TEXT}\n\n${ORDER_VIDEO_PROMPT}`;
    return {
        replyText: null,
        sendImages: [],
        sendProductCards: [{
            imageUrl: getProductImageUri(product, productsPool),
            body,
            buttonText: options.buttonText || 'View & Buy 🛒',
            url
        }]
    };
}

// A category that exists in the catalog but currently has zero stock across every listing in it
// (see the out-of-stock short-circuit in the SEARCH case above) — tells the customer plainly
// instead of silently substituting a different category's product. Points to the parent group's
// browse page as the closest available alternative, same as buildCrossGroupConflictReply does.
function buildCategoryOutOfStockReply(categoryName) {
    const capName = categoryName.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
    const parent = getParentCategory(categoryName);
    const parentDisplay = PARENT_GROUP_DISPLAY[parent];
    const altLine = parentDisplay
        ? `\n\nஇதற்குள் மத்த ${parentDisplay.name.replace(' (formal)', '')} collection பாருங்களா? 👉 ${getCategoryUrl(parent)}`
        : '';
    const replyText = `😔 *${capName}* தற்போது Out of Stock Sir.\n\nStock வந்தவுடன் தெரிவிக்கிறோம்! 🙏${altLine}\n\n📞 Help: 8825325096 / 7418755096`;
    return { replyText, sendImages: [] };
}

// Product Availability Check, Scenario A (category mentioned with no color, or a mentioned color
// that isn't in stock) — replies "Yes, available" with one sample in-stock product's image and a
// button to that category's page on the website. Never lists products in chat text.
function buildCategoryAvailableReply(sampleProduct, productsPool) {
    const productName = (sampleProduct.name || '').toLowerCase();
    
    // If this is a specific product like "Bermuda Shorts", use its specific URL
    let url = null;
    if (productName.includes('bermuda') || productName.includes('barmuda')) {
        url = addWhatsAppUTM('https://www.supercollections.in/product-category/shorts/barmuda-shorts/');
    } else {
        // Otherwise, use the category URL
        const categoryName = sampleProduct.category || 'this category';
        url = getCategoryUrl(categoryName);
    }
    
    const categoryName = sampleProduct.category || 'this category';
    const capName = categoryName.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
    const body = `Yes, available ✅\n\n👔 *${capName}*\n\n${ORDER_STEPS_TEXT}\n\n${ORDER_VIDEO_PROMPT}`;
    return {
        replyText: null,
        sendImages: [],
        sendProductCards: [{
            imageUrl: getProductImageUri(sampleProduct, productsPool),
            body,
            buttonText: 'Shop Now',
            url: url
        }]
    };
}

// Finds one in-stock product representing a TOP_CATEGORY_MENU_NAMES entry, for the
// AWAITING_TOP_CATEGORY_SELECTION handler to feed into buildCategoryAvailableReply (Scenario A)
// above. getParentCategory() alone can't tell "Pants" apart from "Track Pants" (both classify as
// 'Pants' there, since the flat subcategory sort only needed Shirts/T-Shirts/Pants/Shorts
// buckets) — isTrackOrCargoPant mirrors the same track/cargo/jogger/trouser check getCrossSellOffer
// already uses to split that group for cross-sell purposes.
const isTrackOrCargoPant = (p) => {
    const cat = (p.category || '').toLowerCase();
    const name = (p.name || '').toLowerCase();
    return cat.includes('track') || cat.includes('trach') || cat.includes('cargo') ||
        name.includes('track') || name.includes('trach') || name.includes('cargo') ||
        isCargoTrackPant(p) || isTrouser(p) || isJogger(p);
};

function findSampleProductForTopCategory(categoryName, products) {
    const inStock = products.filter(p => Number(p.stock) > 0);
    switch (categoryName) {
        case 'Shirts':
            return inStock.find(p => getParentCategory(p.category) === 'Shirts');
        case 'T-Shirts':
            return inStock.find(p => getParentCategory(p.category) === 'T-Shirts');
        case 'Pants':
            return inStock.find(p => getParentCategory(p.category) === 'Pants' && !isTrackOrCargoPant(p));
        case 'Track Pants':
            return inStock.find(p => getParentCategory(p.category) === 'Pants' && isTrackOrCargoPant(p));
        case 'Imported Shorts':
            return inStock.find(p => getParentCategory(p.category) === 'Shorts');
        case 'Men':
            return inStock.find(p => getParentCategory(p.category) === 'Men');
        case 'New Arrivals':
            return inStock.find(p => getParentCategory(p.category) === 'New Arrivals');
        default:
            return undefined;
    }
}

// Sets up the session for the numbered flat-subcategory-list flow and builds that list for one
// parent category — shared by the CATEGORY case below and by SEARCH's ambiguous-generic-term
// fallback (see GENERIC_PRODUCT_WORDS in the SEARCH case), so both routes into this same flow use
// one implementation instead of two drifting copies.
function showSubcategoryListForParent(selectedParent, products, session) {
    session.selectedParentCategory = selectedParent;
    session.state = "AWAITING_SUBCATEGORY_SELECTION";
    session.pendingProduct = null;
    session.selectedSize = null;
    session.searchProducts = [];
    session.lastRecommendation = null;
    session.isRecommendation = false;
    session.fromCrossSell = false;
    session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
    session.cartCrossSellShown = false;

    const subcategoryCounts = {};
    products.forEach(p => {
        if (Number(p.stock) > 0 && getParentCategory(p.category) === selectedParent) {
            const sub = p.category || 'General';
            subcategoryCounts[sub] = (subcategoryCounts[sub] || 0) + 1;
        }
    });

    const subs = Object.keys(subcategoryCounts).filter(sub => subcategoryCounts[sub] > 0);
    subs.sort((a, b) => a.localeCompare(b));
    session.subCategories = subs;

    return makeSubcategoriesListResponse(subs, subcategoryCounts, selectedParent);
}

async function handleIntent(intentResult, session, products, from) {
    switch (intentResult.type) {
        case 'ORDER_DELIVERY_COMPLAINT': {
            const { orderRowId, orderDisplayNumber } = intentResult;
            console.log(`[OrderComplaint] ⚠️ ${from} reported order ${orderRowId || '(unknown — free-text complaint, no order id attached)'} as NOT delivered — flagging for review.`);
            if (orderRowId) {
                try {
                    const { error } = await supabase
                        .from('orders')
                        .update({ delivery_complaint_at: new Date().toISOString() })
                        .ilike('id', orderRowId);
                    if (error) {
                        console.error('[OrderComplaint] ❌ Failed to flag order in Supabase:', error.message);
                    }
                } catch (err) {
                    console.error('[OrderComplaint] ❌ Unexpected error flagging order:', err.message);
                }
            }
            const orderRef = orderDisplayNumber ? ` (#${orderDisplayNumber})` : '';
            // Free-text complaint (no order id attached): give direct contact numbers.
            // Button-reply complaint (specific order id): flag the row and give the old reply.
            if (!orderRowId) {
                return {
                    replyText: `😔 Sorry to hear that!\nPlease contact our team directly:\n📞 +91 8668066503\n📞 +91 7418755096`,
                    sendImages: []
                };
            }
            return {
                replyText: `😔 Sorry to hear that! We've flagged your order${orderRef} for review. Our team will contact you shortly to resolve this. 🙏`,
                sendImages: []
            };
        }
        case 'CANCEL_SHOPPING': {
            return {
                replyText: `👍 Sari! Edhuvum venuma?\n\n*menu* type panni browse pannunga, illa enna venum nu sollunga! 😊`,
                sendImages: []
            };
        }
        case 'SHOP_MORE': {
            session.pendingProduct = null;
            session.selectedSize = null;
            session.fromCrossSell = false;
            return goToTopCategoryMenu(session, products);
        }
        case 'ORDER_HELP': {
            session.awaitingOrderHelpChoice = false;
            return {
                replyText: "📦 *Order Status & Delivery Info:*\n\n⏱️ *Delivery Time:*\n- Tamil Nadu — 5-7 working days\n- Other states — 7-9 working days\n\n📲 *Tracking:*\nOrder complete aana piragu tracking ID உங்கள் mobile number ku SMS வரும்!\n\n📞 *Order Enquiries:*\n- +91 8825325096\n- +91 7418755096\n🕘 Available: 9 AM – 7 PM",
                sendImages: []
            };
        }
        case 'CUSTOMER_SUPPORT': {
            return {
                replyText: CUSTOMER_SUPPORT_MESSAGE,
                sendImages: []
            };
        }
        case 'ORDER_GUIDANCE_VIDEO': {
            if (!ORDER_GUIDANCE_VIDEO_ENABLED) {
                return {
                    replyText: "Order guidance video is currently unavailable.",
                    sendImages: []
                };
            }
            try {
                await sendVideoGuideCard(from);
                await logChatMessage(from, 'bot', ORDER_GUIDANCE_VIDEO_FALLBACK);
                return {
                    replyText: "Order guidance video shared above.",
                    sendImages: []
                };
            } catch (err) {
                console.error('[OrderGuidanceVideo] Failed to send video guide card:', JSON.stringify(err.response?.data || err.message, null, 2));
                return {
                    replyText: ORDER_GUIDANCE_VIDEO_FALLBACK,
                    sendImages: []
                };
            }
        }
        case 'LOCATION': {
            try {
                await sendLocationCard(from);
                await logChatMessage(from, 'bot', 'Store Location\n127 Srinivasa Street, Udumalpet - 642126');
                return {
                    replyText: "Store location shared above.",
                    sendImages: []
                };
            } catch (err) {
                console.error('[Location] Failed to send location card:', JSON.stringify(err.response?.data || err.message, null, 2));
                return {
                    replyText: "Store Location\n127 Srinivasa Street, Udumalpet - 642126",
                    sendImages: []
                };
            }
        }
        case 'ORDER_HELP_CHOICE': {
            // Keep the flag armed after 1-3 so the customer can immediately type another digit
            // (the FAQ reply text itself invites this: "Reply 4 to talk to our team"). Only
            // choice 4 (terminal — hands off to a human) clears it.
            session.awaitingOrderHelpChoice = intentResult.choice !== '4';
            console.log('[IntroMenu] Order Help choice selected:', intentResult.choice, 'for', from);
            return await handleOrderHelpChoice(intentResult.choice, from);
        }
        case 'CLEAR_CART': {
            return {
                replyText: `👍 Sari! Edhuvum venuma?\n\n*menu* type panni browse pannunga, illa enna venum nu sollunga! 😊`,
                sendImages: []
            };
        }
        case 'HUMAN': {
            return {
                replyText: "Sure! 🙋‍♂️ We have paused the chat assistant. Our representative will connect with you shortly.",
                sendImages: [],
                isHumanHandoff: true
            };
        }
        case 'THANKS': {
            return {
                replyText: "🙏 You're welcome! Happy shopping with Super Collections. Type *menu* anytime to browse more, or *order help* for order questions. 😊",
                sendImages: []
            };
        }
        case 'ACKNOWLEDGMENT': {
            return {
                replyText: ACKNOWLEDGMENT_REPLY,
                sendImages: []
            };
        }
        case 'CHECKOUT': {
            return {
                replyText: `🛒 Order panna website ku ponga - size & colour select panni, easy ah checkout pannalam! 👇\n${SHOP_URL}\n\n*menu* type panni products paarunga! 😊`,
                sendImages: []
            };
        }
        case 'FAQ': {
            let replyText = intentResult.reply;
            // Only drag the current step's prompt back into the reply when the customer is mid
            // multi-step input (checkout, size/qty, order confirmation) — there's nothing they
            // still owe the bot while just browsing a category/product list, so re-dumping the
            // subcategory menu after a plain FAQ answer is unnecessary noise.
            if (!isAtTopLevelMenu(session) && !isPassivelyBrowsing(session)) {
                const statePrompt = await getStatePrompt(session, products);
                if (statePrompt.replyText) {
                    replyText += `\n\nFeel free to continue shopping: 😊\n\n${statePrompt.replyText}`;
                } else {
                    replyText += `\n\nFeel free to continue shopping: 😊`;
                }
                return {
                    replyText,
                    sendImages: statePrompt.sendImages || [],
                    sendButtons: statePrompt.sendButtons || null,
                    sendList: statePrompt.sendList || null,
                    listContext: statePrompt.listContext || null
                };
            }
            return { replyText, sendImages: [] };
        }
        case 'GREETING': {
            session.fromCrossSell = false;
            session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
            session.cartCrossSellShown = false;
            session.awaitingOrderHelpChoice = false;
            if (session.cart && session.cart.length > 0) {
                session.state = "AWAITING_PENDING_CART_DECISION";
                return await getStatePrompt(session, products);
            }
            session.pendingProduct = null;
            session.selectedSize = null;
            session.lastRecommendation = null;
            session.selectedSubCategory = null;
            session.isRecommendation = false;

            console.log('[IntroMenu] Greeting detected — showing main menu for', from);
            session.state = "AWAITING_MAIN_MENU_SELECTION";

            const couponWelcomeReply = await getActiveCouponWelcomeReply();
            if (couponWelcomeReply) {
                await sendText(from, MAIN_MENU_TEXT);
                await logChatMessage(from, 'bot', MAIN_MENU_TEXT);
                return { replyText: couponWelcomeReply, sendImages: [] };
            }
            return {
                replyText: MAIN_MENU_TEXT,
                sendImages: []
            };
        }
        case 'MAIN_MENU_SELECT': {
            // The customer listed more than one number at once (e.g. "1,2 & 3") — we've already
            // acted on the first (intentResult.choice), so just append a note instead of either
            // spamming every option back-to-back or rejecting the whole message as unparseable.
            const note = intentResult.multipleFound ? `\n\n${MULTIPLE_CATEGORY_NOTE}` : '';
            const parentMap = {
                '1': 'Shirts',
                '2': 'T-Shirts',
                '3': 'Pants',
                '4': 'Track Pants',
                '5': 'Shorts'
            };
            const parentName = parentMap[intentResult.choice];
            if (parentName) {
                const subResponse = showSubcategoryListForParent(parentName, products, session);
                if (subResponse) {
                    if (note && subResponse.replyText) subResponse.replyText += note;
                    return subResponse;
                }
            }
            const link = CATEGORY_LINKS[intentResult.choice];
            if (link) {
                return {
                    replyText: `${link.emoji} *${link.name} Collection*\n${link.name} Order பண்ண இந்த Link-ஐ Click பண்ணுங்க 👇\n${link.url}\n\n${ORDER_STEPS_TEXT}\n\n${ORDER_VIDEO_PROMPT}${note}`,
                    sendImages: []
                };
            }
            if (intentResult.choice === '7') {
                const helpResponse = await handleIntent({ type: 'ORDER_HELP' }, session, products, from);
                if (note && helpResponse?.replyText) helpResponse.replyText += note;
                return helpResponse;
            }
            if (intentResult.choice === '8') {
                const supportResponse = await handleIntent({ type: 'CUSTOMER_SUPPORT' }, session, products, from);
                if (note && supportResponse?.replyText) supportResponse.replyText += note;
                return supportResponse;
            }
            if (intentResult.choice === '9') {
                return {
                    replyText: SIZE_GUIDE_TEXT + note,
                    sendImages: []
                };
            }
            return { replyText: MAIN_MENU_TEXT, sendImages: [] };
        }
        case 'CATEGORY': {
            const categoryCounts = getCategoryCounts(products);
            const parents = getSortedParents(categoryCounts);
            const selectedParent = matchParentCategory(intentResult.category, parents);

            if (selectedParent) {
                return showSubcategoryListForParent(selectedParent, products, session);
            }
            // If match fails, fall through to SEARCH
        }
        case 'SEARCH': {
            const query = intentResult.query || intentResult.category || '';

            // Extract price ceiling before cleaning
            let maxPrice = null;
            const underMatch = query.toLowerCase().match(/(?:under|below|less than)\s*₹?\s*(\d+)/);
            if (underMatch) maxPrice = parseInt(underMatch[1], 10);

            const applyPriceFilter = (list) => {
                if (!maxPrice) return list;
                return list.filter(p => {
                    const parsed = parseFloat(String(p.price || '').replace(/[^\d.]/g, ''));
                    return !isNaN(parsed) && parsed <= maxPrice;
                });
            };

            const inStock = products.filter(p => Number(p.stock) > 0);

            // ─── Catalog-driven scoring search (replaces hardcoded BRAND_KEYWORDS) ───
            // STEP A — strip filler/stop/size words, leaving meaningful query words; split those
            // into colors (filter only, never decide the category) vs. generic product-type words
            // ("shirt", "tshirt") vs. everything else ("specific" words — brand/style/pattern,
            // e.g. "branded", "polo", "stripe" — read straight from catalog data, not a fixed list).
            const cleanedQ = cleanSearchQuery(query);
            // Checked against the full cleaned string, before word-splitting, so a compound colour
            // name is captured whole (see COMPOUND_COLOR_KEYWORDS above) rather than losing all but
            // its last word once queryWords splits it apart.
            const compoundColorMatch = COMPOUND_COLOR_KEYWORDS.find(c => cleanedQ.includes(c)) || null;
            const queryWords = cleanedQ.split(/\s+/).filter(w =>
                w.length > 0 && !SEARCH_EN_STOP.has(w) && !SEARCH_TA_STOP.has(w) &&
                (!SIZE_KEYWORDS.has(w) || w === '2xl' || w === 'xxl') && !/^\d+$/.test(w)
            );
            const colorTerms = queryWords.filter(w => COLOR_KEYWORDS.includes(w));
            const genericWords = queryWords.filter(w =>
                GENERIC_PRODUCT_WORDS.has(w) || GENERIC_PRODUCT_WORDS.has(simpleStem(w)));
            const specificWords = queryWords.filter(w =>
                !COLOR_KEYWORDS.includes(w) && !GENERIC_PRODUCT_WORDS.has(w) && !GENERIC_PRODUCT_WORDS.has(simpleStem(w)));
            const hasJeansTerm = queryWords.includes('jeans') || queryWords.includes('jean');

            // Reset per-flow state regardless of which branch below fires — mirrors the
            // housekeeping the old single-card path always did, minus AWAITING_MODEL_SELECTION/
            // searchProducts (neither scenario below offers an in-chat "reply 1 to select" step;
            // the CTA button sends the customer straight to the website instead).
            session.pendingProduct = null;
            session.selectedSize = null;
            session.isRecommendation = false;
            session.fromCrossSell = false;
            session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
            session.cartCrossSellShown = false;

            // A query left with ONLY generic product-type word(s) (e.g. bare "shirt" or "tshirt",
            // no color and no specific brand/style word) can't confidently resolve to ONE
            // subcategory — "shirt" alone matches White Shirts, Plain Shirts, Branded Shirts, and
            // every other real Shirts subcategory all at once. Show the existing numbered
            // subcategory list for that parent group instead of silently guessing one, UNLESS the
            // parent group itself has a direct subcategory match (e.g. "Shorts" has an exact "Shorts"
            // subcategory with products, which should render directly as an image grid).
            if (genericWords.length > 0 && specificWords.length === 0 && colorTerms.length === 0 && !hasJeansTerm) {
                if (genericWords.includes('track')) {
                    const threePcsProducts = inStock.filter(p =>
                        p.category === '3pcs Track Pants' ||
                        (Array.isArray(p.categories) && p.categories.includes('3pcs Track Pants')) ||
                        (p.name || '').toLowerCase().includes('3pcs track pant')
                    );
                    if (threePcsProducts.length > 0) {
                        session.selectedParentCategory = 'Track Pants';
                        session.selectedSubCategory = '3pcs Track Pants';
                        session.searchProducts = threePcsProducts;
                        session.state = "AWAITING_SUBCATEGORY_SELECTION";
                        return await prepareProductsPageResponse(session, products, '🏃 3pcs Track Pants', { subCategoryDisplayName: '3pcs Track Pants' });
                    }
                }
                if (genericWords.some(w => w === 'tshirt' || w === 'tshirts' || simpleStem(w) === 'tshirt')) {
                    const tShirtProducts = inStock.filter(p =>
                        (p.category === 'T-Shirts' && !p.name.toLowerCase().includes('dry fit') && !p.name.toLowerCase().includes('acid wash')) ||
                        p.name.toLowerCase().includes('polo t-shirt')
                    );
                    if (tShirtProducts.length > 0) {
                        session.selectedParentCategory = 'T-Shirts';
                        session.selectedSubCategory = 'T-Shirts';
                        session.searchProducts = tShirtProducts;
                        session.state = "AWAITING_SUBCATEGORY_SELECTION";
                        return await prepareProductsPageResponse(session, products, '👕 T-Shirts', { subCategoryDisplayName: 'T-Shirts' });
                    }
                }
                const parentName = GENERIC_TERM_TO_PARENT[genericWords[0]] || GENERIC_TERM_TO_PARENT[simpleStem(genericWords[0])];
                if (parentName) return showSubcategoryListForParent(parentName, products, session);
            }

            if (queryWords.length === 0) {
                return buildGuidedFallbackReply(session);
            }

            // If the query is specifically asking for polo fit pants, route directly to Polofit Pant
            const isPoloPantQuery = (queryWords.includes('polo') || cleanedQ.includes('polo') || queryWords.includes('polofit') || cleanedQ.includes('polofit')) &&
                (queryWords.includes('pant') || cleanedQ.includes('pant') || queryWords.includes('pants') || cleanedQ.includes('pants') || queryWords.includes('fit') || cleanedQ.includes('fit')) &&
                colorTerms.length === 0 && !compoundColorMatch &&
                !queryWords.includes('tshirt') && !cleanedQ.includes('tshirt') && !queryWords.includes('t-shirt') && !cleanedQ.includes('t-shirt') && !cleanedQ.includes('t shirt');
            if (isPoloPantQuery) {
                const poloPantProducts = inStock.filter(p =>
                    (p.category || '').toLowerCase().includes('polofit') ||
                    (p.category || '').toLowerCase().includes('polo fit') ||
                    (p.name || '').toLowerCase().includes('polofit') ||
                    (p.name || '').toLowerCase().includes('polo fit') ||
                    (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('polofit') || (c || '').toLowerCase().includes('polo fit')))
                );
                if (poloPantProducts.length > 0) {
                    session.selectedParentCategory = 'Pants';
                    session.selectedSubCategory = 'Polofit Pant';
                    if (poloPantProducts.length > 1) {
                        session.searchProducts = poloPantProducts;
                        session.state = "AWAITING_SUBCATEGORY_SELECTION";
                        return await prepareProductsPageResponse(session, products, '👖 Polofit Pant', { subCategoryDisplayName: 'Polofit Pant' });
                    }
                    return buildCategoryAvailableReply(poloPantProducts[0], products);
                }
            }

            // If the query is specifically asking for polo t-shirts, route directly to Polo T-Shirt
            const hasExplicitTShirtWord = queryWords.includes('tshirt') || cleanedQ.includes('tshirt') || queryWords.includes('t-shirt') || cleanedQ.includes('t-shirt') || cleanedQ.includes('t shirt');
            const isPoloQuery = (queryWords.includes('polo') || cleanedQ.includes('polo') || cleanedQ.includes('plofo') || cleanedQ.includes('plofi')) &&
                !queryWords.includes('pant') && !cleanedQ.includes('pant') && !queryWords.includes('pants') && !cleanedQ.includes('pants') &&
                !cleanedQ.includes('us polo') &&
                (hasExplicitTShirtWord || (!queryWords.includes('fit') && !cleanedQ.includes('fit'))) &&
                colorTerms.length === 0 && !compoundColorMatch;
            if (isPoloQuery) {
                const poloProducts = inStock.filter(p =>
                    (p.category || '').toLowerCase() === 'polo t-shirt' ||
                    (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'polo t-shirt')) ||
                    (p.name || '').toLowerCase().startsWith('polo t-shirt -')
                );
                if (poloProducts.length > 0) {
                    session.selectedParentCategory = 'T-Shirts';
                    session.selectedSubCategory = 'Polo T-Shirt';
                    session.searchProducts = poloProducts;
                    session.state = "AWAITING_SUBCATEGORY_SELECTION";
                    return await prepareProductsPageResponse(session, products, '👕 Polo T-Shirt', { subCategoryDisplayName: 'Polo T-Shirt' });
                }
            }

            // ─── Out-of-stock category short-circuit ───
            // STEP B below scores categories using an index built ONLY from in-stock products, by
            // design, so a customer is never sent to a dead product page. But that means a category
            // that still exists in the catalog yet currently has ZERO stock across every listing in
            // it (e.g. "White Shirts" with its one item sold out) silently vanishes from that index,
            // and the query falls through to whichever unrelated in-stock category happens to share
            // a word (e.g. "linen white shirt" resolving to "Lenin Plain Shirts" purely because both
            // share "shirt") — the customer gets shown the wrong product instead of "out of stock".
            // Score against the FULL catalog (including out-of-stock listings) first; if that
            // clearly names one specific category and NONE of its products are in stock, say so
            // directly instead of silently substituting a different category's answer.
            const { index: fullCatalogIndex, vocab: fullCatalogVocab } = buildCatalogIndex(products);
            const { scores: fullScores } = scoreCategoryMatches(
                queryWords, fullCatalogIndex, fullCatalogVocab, new Set(colorTerms));
            let bestFullCategory = null, bestFullScore = 0;
            for (const [cat, score] of fullScores) {
                if (score > bestFullScore) { bestFullScore = score; bestFullCategory = cat; }
            }
            // Threshold of 3 requires at least one category-NAME-level hit (weight 2) plus
            // something else, so a single loose weight-1 title mention can't trigger this alone.
            if (bestFullCategory && bestFullScore >= 3) {
                const normBestFull = bestFullCategory.toLowerCase().replace(/s\b/g, '').trim();
                const hasStock = products.some(p =>
                    Number(p.stock) > 0 &&
                    ((p.category || '').toLowerCase().replace(/s\b/g, '').trim() === normBestFull ||
                     (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().replace(/s\b/g, '').trim() === normBestFull))));
                if (!hasStock) {
                    return buildCategoryOutOfStockReply(bestFullCategory);
                }
            }

            // STEP B — build a fresh category-keyword index from the live in-stock catalog (no
            // hardcoded brand/category list) and score every category by keyword overlap: a word
            // matching a category NAME counts double a word that only matches inside a product
            // NAME, so a specific subcategory ("Branded Shirts") naturally outscores an unrelated
            // category that merely shares a generic word ("shirt").
            const { index: catalogIndex, vocab: catalogVocab } = buildCatalogIndex(inStock);
            const { scores: allScores, hasUnmatchedTerm } = scoreCategoryMatches(
                queryWords, catalogIndex, catalogVocab, new Set(colorTerms));

            // A genuine catalog-unmatched word (e.g. "Korean") means the customer asked for a
            // specific attribute/origin/brand we don't carry at all — refuse to fall back to ANY
            // category/product suggestion instead of guessing from the remaining words.
            if (hasUnmatchedTerm) {
                return buildGuidedFallbackReply(session);
            }

            // Cross-group conflict check — a specific brand/style/pattern word (e.g. "stripe")
            // combined with a generic product-type word that explicitly names a different group
            // (e.g. "tshirt" -> T-Shirts) must never be silently resolved by guessing. Only flag a
            // conflict when the implied group's best score doesn't even beat the specific words'
            // own best category — i.e. the specific words genuinely point elsewhere and the
            // implied group can't out-compete that on the catalog data itself.
            if (specificWords.length > 0 && genericWords.length > 0) {
                const genericTermInQuery = genericWords[0];
                const impliedParent = GENERIC_TERM_TO_PARENT[genericTermInQuery] || GENERIC_TERM_TO_PARENT[simpleStem(genericTermInQuery)];
                if (impliedParent) {
                    const { scores: specificScores } = scoreCategoryMatches(specificWords, catalogIndex, catalogVocab);
                    let specificBestCat = null, specificBestScore = 0;
                    for (const [cat, score] of specificScores) {
                        if (score > specificBestScore) { specificBestScore = score; specificBestCat = cat; }
                    }
                    if (specificBestCat && getParentCategory(specificBestCat) !== impliedParent) {
                        let bestInImpliedParent = null, bestImpliedScore = 0;
                        for (const [cat, score] of allScores) {
                            if (getParentCategory(cat) === impliedParent && score > bestImpliedScore) {
                                bestImpliedScore = score; bestInImpliedParent = cat;
                            }
                        }
                        if (!bestInImpliedParent || bestImpliedScore <= specificBestScore) {
                            return buildCrossGroupConflictReply(specificWords, specificBestCat, impliedParent);
                        }
                    }
                }
            }

            if (allScores.size === 0) {
                return buildGuidedFallbackReply(session);
            }

            // Highest score wins. Ties are broken FIRST toward a category whose own name directly
            // names the customer's colour word (e.g. "White Shirts" for a "white" query) - a colour
            // is the customer identifying a specific look, not a fabric/pattern, so it should win
            // over a fabric/pattern subcategory tied on the same score purely because both share the
            // generic word "shirt" (e.g. "linen shirt white"/"Lenin Plain Shirts" tying "White
            // Shirts" - without this, the longer name "Lenin Plain Shirts" used to win the tie and
            // the reply showed a Lenin Plain (White) product instead of the actual White Shirts
            // page). Only then fall back to the longer/more specific category name (e.g. "Branded
            // Shirts" over plain "Shirts").
            const colorPriorityTerm = compoundColorMatch || colorTerms[0] || null;
            const categoryNameHasColorWord = (cat) =>
                !!colorPriorityTerm && !!cat &&
                normalizeSearchSpelling(stripSearchPunctuation(cat.toLowerCase())).includes(colorPriorityTerm);
            const isExactCategoryMatch = (cat) => {
                if (!cat) return false;
                const catNorm = simpleStem(normalizeSearchSpelling(stripSearchPunctuation(cat.toLowerCase())).trim());
                const qNorm = simpleStem(cleanedQ.trim());
                return catNorm === qNorm;
            };

            let bestCategory = null, bestScore = 0;
            for (const [cat, score] of allScores) {
                if (score > bestScore) {
                    bestScore = score; bestCategory = cat;
                } else if (score === bestScore) {
                    const candidateExact = isExactCategoryMatch(cat);
                    const currentExact = isExactCategoryMatch(bestCategory);
                    if (candidateExact && !currentExact) {
                        bestCategory = cat;
                    } else if (!candidateExact && currentExact) {
                        // Keep current exact match
                    } else {
                        // Prefer candidate that matches a specific non-color word (e.g. "hoody" over "Lenin White Shirts" on "white hoodie")
                        const candidateHasSpecific = specificWords.some(w => normalizeSearchSpelling(cat.toLowerCase()).includes(w));
                        const currentHasSpecific = specificWords.some(w => normalizeSearchSpelling((bestCategory || '').toLowerCase()).includes(w));
                        if (candidateHasSpecific && !currentHasSpecific) {
                            bestCategory = cat;
                        } else if (!candidateHasSpecific && currentHasSpecific) {
                            // Keep current
                        } else {
                            const candidateHasColor = categoryNameHasColorWord(cat);
                            const currentHasColor = categoryNameHasColorWord(bestCategory);
                            if (candidateHasColor && !currentHasColor) {
                                bestCategory = cat;
                            } else if (candidateHasColor === currentHasColor) {
                                const candidatePrimaryCount = inStock.filter(p => p.category === cat).length;
                                const currentPrimaryCount = inStock.filter(p => p.category === bestCategory).length;
                                if (candidatePrimaryCount > 0 && currentPrimaryCount === 0) {
                                    bestCategory = cat;
                                } else if (currentPrimaryCount > 0 && candidatePrimaryCount === 0) {
                                    // Keep current
                                } else if (cat.length > (bestCategory || '').length) {
                                    bestCategory = cat;
                                }
                            }
                        }
                    }
                }
            }

            // Specific routing for linen pants queries:
            // When customer types "linen pant", "linen pants", "lenin pant", "lenin pants", etc.
            const isLinenPantSearch = (queryWords.includes('lenin') || queryWords.includes('linen') || cleanedQ.includes('linen') || cleanedQ.includes('lenin')) &&
                (queryWords.includes('pant') || queryWords.includes('pants') || cleanedQ.includes('pant') || cleanedQ.includes('pants'));

            if (isLinenPantSearch) {
                const linenPantCat = inStock.find(p => (p.category || '').toLowerCase() === 'linen pants')?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('linen pant'))?.category
                    || 'Linen Pants';
                bestCategory = linenPantCat;
            }

            // Specific routing for bootcut pants queries:
            // When customer types "bootcut", "boot cut", "bootcut pant", "boot cut pant", etc.
            const isBootcutSearch = queryWords.includes('bootcut') || cleanedQ.includes('bootcut') ||
                query.toLowerCase().includes('bootcut') || query.toLowerCase().includes('boot cut');

            if (isBootcutSearch) {
                const bootcutCat = inStock.find(p => (p.category || '').toLowerCase() === 'bootcut pants')?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('bootcut'))?.category
                    || 'Bootcut Pants';
                bestCategory = bootcutCat;
            }

            // Specific routing for Jeans Pant queries (excluding explicit "offer jeans"):
            const isOfferJeansSearch = (cleanedQ.includes('offer') || queryWords.includes('offer')) &&
                (cleanedQ.includes('jean') || queryWords.some(w => w.includes('jean')));
            const isJeansPantSearch = !isOfferJeansSearch &&
                (cleanedQ.includes('jean') || queryWords.some(w => w === 'jean' || w === 'jeans'));
            if (isOfferJeansSearch) {
                bestCategory = inStock.find(p => (p.category || '').toLowerCase() === 'offer jeans pant')?.category
                    || 'Offer Jeans Pant';
            } else if (isJeansPantSearch) {
                bestCategory = inStock.find(p => (p.category || '').toLowerCase() === 'jeans pant')?.category
                    || inStock.find(p => (p.category || '').toLowerCase() === 'jean pant')?.category
                    || 'Jeans Pant';
            }

            // Specific routing for linen / Korean linen shirt queries:
            // When customer types "lenin", "linen", "korean linen shirt", "linen shirt", etc.
            // without specifying "half sleeve" or "cotton" or "pant", route directly to "Korean Linen Shirts".
            const isLinenSearch = (queryWords.includes('lenin') || queryWords.includes('linen') || queryWords.includes('korean')) &&
                !queryWords.includes('pant') && !cleanedQ.includes('pant') &&
                !queryWords.includes('pants') && !cleanedQ.includes('pants') &&
                !queryWords.includes('half') && !cleanedQ.includes('half') &&
                !queryWords.includes('cotton') && !cleanedQ.includes('cotton');

            if (isLinenSearch && !isLinenPantSearch) {
                const isKoreanQuery = queryWords.includes('korean') || cleanedQ.includes('korean');
                const targetLinenCat = isKoreanQuery
                    ? inStock.find(p => (p.category || '').toLowerCase() === 'korean linen shirts')?.category
                    : (inStock.find(p => (p.category || '').toLowerCase() === 'linen shirt')?.category
                        || inStock.find(p => (p.category || '').toLowerCase() === 'korean linen shirts')?.category);
                if (targetLinenCat) {
                    bestCategory = targetLinenCat;
                }
            }

            // Specific routing for acid wash queries:
            // When customer types "acid wash", "acid wash t shirt", "acid wash tshirt", etc.
            // route directly to "Acid Wash T Shirts".
            const isAcidWashSearch = cleanedQ.includes('acid') || queryWords.includes('acid');
            if (isAcidWashSearch) {
                const acidWashCat = inStock.find(p => (p.category || '').toLowerCase() === 'acid wash t shirts')?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('acid'))?.category
                    || 'Acid Wash T Shirts';
                bestCategory = acidWashCat;
            }

            // Specific routing for Cargo Track queries:
            const isCargoTrackSearch = (cleanedQ.includes('cargo') || queryWords.includes('cargo')) &&
                (cleanedQ.includes('track') || queryWords.includes('track') || cleanedQ.includes('trak') || queryWords.includes('trak') || cleanedQ.includes('tarck') || queryWords.includes('tarck'));
            if (isCargoTrackSearch) {
                const cargoTrackCat = inStock.find(p => (p.category || '').toLowerCase() === 'cargo track')?.category
                    || 'Cargo Track';
                bestCategory = cargoTrackCat;
            }

            // Specific routing for Lycra shorts queries:
            const isLycraShortsSearch = (cleanedQ.includes('lycra') || queryWords.includes('lycra')) &&
                (cleanedQ.includes('short') || queryWords.includes('short') || cleanedQ.includes('shorts') || queryWords.includes('shorts') || cleanedQ.includes('shot') || queryWords.includes('shot'));
            if (isLycraShortsSearch) {
                const lycraShortCat = inStock.find(p => (p.category || '').toLowerCase().includes('lycra shorts'))?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('lycra') && (p.category || '').toLowerCase().includes('short'))?.category
                    || 'Lycra Shorts';
                bestCategory = lycraShortCat;
            }

            // Specific routing for Lycra track pants queries:
            const isLycraTrackSearch = !isLycraShortsSearch && (cleanedQ.includes('lycra') || queryWords.includes('lycra'));
            if (isLycraTrackSearch) {
                const lycraCat = inStock.find(p => (p.category || '').toLowerCase() === 'lycra track pant')?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('lycra') && !(p.category || '').toLowerCase().includes('short'))?.category
                    || 'Lycra Track Pant';
                bestCategory = lycraCat;
            }

            // Specific routing for Popcorn Track Pant queries:
            const isPopcornTrackSearch = cleanedQ.includes('popcorn') || queryWords.includes('popcorn') ||
                cleanedQ.includes('popcorm') || queryWords.includes('popcorm') ||
                cleanedQ.includes('popcon') || queryWords.includes('popcon');
            if (isPopcornTrackSearch) {
                const popcornCat = inStock.find(p => (p.category || '').toLowerCase() === 'popcorn track pant')?.category
                    || 'Popcorn Track Pant';
                bestCategory = popcornCat;
            }

            // Specific routing for White Track Pant queries:
            const isWhiteTrackSearch = (cleanedQ.includes('white') || queryWords.includes('white')) &&
                (cleanedQ.includes('track') || queryWords.includes('track') || cleanedQ.includes('trak') || queryWords.includes('trak') || cleanedQ.includes('tarck') || queryWords.includes('tarck'));
            if (isWhiteTrackSearch) {
                const whiteTrackCat = inStock.find(p => (p.category || '').toLowerCase() === 'white track pant')?.category
                    || 'White Track Pant';
                bestCategory = whiteTrackCat;
            }

            // Specific routing for Track Pants (3 Pc Track Pant) queries:
            const is3pcsTrackSearch = !isLycraTrackSearch && !isLycraShortsSearch && !isCargoTrackSearch && !isPopcornTrackSearch && !isWhiteTrackSearch && (cleanedQ.includes('3pcs') || queryWords.includes('3pcs') ||
                ((queryWords.includes('track') || cleanedQ.includes('track') || queryWords.includes('tac') || queryWords.includes('tacs') || queryWords.includes('trak') || queryWords.includes('tarck')) &&
                 !queryWords.includes('popcorn') && !cleanedQ.includes('popcorn') &&
                 !queryWords.includes('popcorm') && !cleanedQ.includes('popcorm') &&
                 !queryWords.includes('adidas') && !cleanedQ.includes('adidas') &&
                 !queryWords.includes('baggy') && !cleanedQ.includes('baggy') &&
                 !queryWords.includes('cargo') && !cleanedQ.includes('cargo') &&
                 !queryWords.includes('lycra') && !cleanedQ.includes('lycra') &&
                 !queryWords.includes('white') && !cleanedQ.includes('white') &&
                 !queryWords.includes('jogger') && !cleanedQ.includes('jogger')));
            if (is3pcsTrackSearch) {
                const trackCat = inStock.find(p => (p.category || '').toLowerCase() === 'track pants')?.category
                    || inStock.find(p => (p.category || '').toLowerCase() === '3pcs track pants')?.category
                    || 'Track Pants';
                bestCategory = trackCat;
            }

            // Specific routing for chava shirts queries:
            const isChavaSearch = cleanedQ.includes('chava') || queryWords.includes('chava');
            if (isChavaSearch) {
                const chavaCat = inStock.find(p => (p.category || '').toLowerCase() === 'chava shirts')?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('chava'))?.category
                    || 'Chava Shirts';
                bestCategory = chavaCat;
            }

            // Specific routing for party wear queries:
            const isPartyWearSearch = cleanedQ.includes('party') || queryWords.includes('party') ||
                cleanedQ.includes('partywear') || queryWords.includes('partywear') ||
                cleanedQ.includes('paryy') || queryWords.includes('paryy');
            if (isPartyWearSearch) {
                const partyWearCat = inStock.find(p => (p.category || '').toLowerCase() === 'party wear shirt')?.category
                    || inStock.find(p => (p.category || '').toLowerCase() === 'party wear')?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('party'))?.category
                    || 'Party Wear Shirt';
                bestCategory = partyWearCat;
            }

            // Specific routing for brush cotton shirt queries:
            // When customer types "brush cotton", "brush cotton shirt", "brush cotton shirts", "brush shirt", etc.
            const isBrushCottonSearch = cleanedQ.includes('brush') || queryWords.includes('brush');
            if (isBrushCottonSearch) {
                const brushCat = inStock.find(p => (p.category || '').toLowerCase() === 'brush cotton shirt')?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('brush'))?.category
                    || 'Brush Cotton Shirt';
                bestCategory = brushCat;
            }

            // Specific routing for Polo Fit Pants queries:
            // When customer types "polo fit pant", "polo fit pants", "polo pant", "polo pants", "polofit", "polofit pant", etc.
            const isPoloPantSearch = (cleanedQ.includes('polo') || queryWords.includes('polo') || cleanedQ.includes('polofit') || queryWords.includes('polofit')) &&
                (cleanedQ.includes('pant') || queryWords.includes('pant') || cleanedQ.includes('pants') || queryWords.includes('pants') || cleanedQ.includes('fit') || queryWords.includes('fit')) &&
                !cleanedQ.includes('tshirt') && !cleanedQ.includes('t shirt') && !cleanedQ.includes('t-shirt') &&
                !queryWords.includes('tshirt') && !queryWords.includes('t-shirt');
            if (isPoloPantSearch) {
                const poloPantCat = inStock.find(p => (p.category || '').toLowerCase().includes('polofit') || (p.category || '').toLowerCase().includes('polo fit'))?.category
                    || 'Polofit Pant';
                bestCategory = poloPantCat;
            }

            // Specific routing for Polo T-Shirt queries:
            const isPoloTShirtSearch = !isPoloPantSearch && !cleanedQ.includes('us polo') && (
                (cleanedQ.includes('polo') || cleanedQ.includes('plofo') || cleanedQ.includes('plofi')) &&
                (cleanedQ.includes('tshirt') || cleanedQ.includes('t shirt') || cleanedQ.includes('t-shirt') || (!cleanedQ.includes('pant') && !cleanedQ.includes('pants') && !cleanedQ.includes('fit')))
            );
            if (isPoloTShirtSearch) {
                const poloCat = inStock.find(p => (p.category || '').toLowerCase() === 'polo t-shirt')?.category
                    || 'Polo T-Shirt';
                bestCategory = poloCat;
            }

            // Specific routing for generic T-Shirts queries:
            const isPoloOrTshirtSearch = !isPoloPantSearch && !isPoloTShirtSearch && (
                cleanedQ === 'tshirt' || cleanedQ === 't shirt' || cleanedQ === 't-shirt' ||
                cleanedQ === 'tshirts' || cleanedQ === 't shirts' || cleanedQ === 't-shirts'
            );
            if (isPoloOrTshirtSearch) {
                const tShirtCat = inStock.find(p => (p.category || '').toLowerCase() === 't-shirts')?.category
                    || 'T-Shirts';
                bestCategory = tShirtCat;
            }

            // Specific routing for Chinese Collar Shirt queries:
            // When customer types "chinese collar", "chinese collar shirt", "chinese collar shirts", "chinese shirt", etc.
            const isChineseCollarSearch = cleanedQ.includes('chinese') || queryWords.includes('chinese');
            if (isChineseCollarSearch) {
                const chineseCat = inStock.find(p => (p.category || '').toLowerCase() === 'chinese collar shirt')?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('chinese'))?.category
                    || 'Chinese Collar Shirt';
                bestCategory = chineseCat;
            }

            // Specific routing for Bottom Embroidery Shirt / Embroidered Shirt queries:
            // When customer types "bottom embroidery shirt", "bottom embroidery", "embroidered shirt", "embroidered", "embroidery", etc.
            const isEmbroideredSearch = cleanedQ.includes('embroid') ||
                queryWords.some(w => w.includes('embroid')) ||
                cleanedQ.includes('bottom embroidery');
            if (isEmbroideredSearch) {
                const embroideredCat = inStock.find(p => (p.category || '').toLowerCase() === 'bottom embroidery shirt')?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('bottom embroidery'))?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('embroid'))?.category
                    || 'Bottom Embroidery Shirt';
                bestCategory = embroideredCat;
            }

            // Specific routing for FIFA Hoody queries:
            const isFifaHoodySearch = (cleanedQ.includes('fifa') || queryWords.includes('fifa') || queryWords.includes('fif')) &&
                (cleanedQ.includes('hood') || cleanedQ.includes('hodd') || queryWords.some(w => w.includes('hood') || w.includes('hodd')));
            if (isFifaHoodySearch) {
                const fifaHoodyCat = inStock.find(p => (p.category || '').toLowerCase() === 'fifa hoody')?.category
                    || 'FIFA Hoody';
                bestCategory = fifaHoodyCat;
            }

            // Specific routing for Hoodies queries:
            const isHoodieSearch = !isFifaHoodySearch && (cleanedQ.includes('hood') || queryWords.some(w => w.includes('hood')));
            if (isHoodieSearch) {
                const hoodieCat = inStock.find(p => (p.category || '').toLowerCase() === 'hoodies')?.category
                    || inStock.find(p => (p.category || '').toLowerCase().includes('hood'))?.category
                    || 'Hoodies';
                bestCategory = hoodieCat;
            }

            // Specific routing for Collar T-Shirt queries (excluding Chinese collar shirts):
            const isCollarTShirtSearch = !isChineseCollarSearch &&
                (cleanedQ.includes('collar') || queryWords.includes('collar')) &&
                (cleanedQ.includes('tshirt') || cleanedQ.includes('t shirt') || cleanedQ.includes('thsirt') || queryWords.includes('tshirt') || queryWords.includes('thsirt'));
            if (isCollarTShirtSearch) {
                const collarCat = inStock.find(p => (p.category || '').toLowerCase() === 'collar t shirt')?.category
                    || 'Collar T Shirt';
                bestCategory = collarCat;
            }

            // Specific routing for Double Pocket Shirt queries (excluding checks):
            const isDoublePocketShirtSearch = !cleanedQ.includes('check') &&
                (cleanedQ.includes('double pocket') || cleanedQ.includes('doublepocket') || cleanedQ.includes('double piket') || cleanedQ.includes('double poket'));
            if (isDoublePocketShirtSearch) {
                const dpCat = inStock.find(p => (p.category || '').toLowerCase() === 'double pocket shirt')?.category
                    || 'Double Pocket Shirt';
                bestCategory = dpCat;
            }

            const categoryProducts = applyPriceFilter(
                inStock.filter(p => {
                    if (isLinenPantSearch) {
                        return (p.category || '').toLowerCase() === 'linen pants' ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'linen pants')) ||
                            (p.name || '').toLowerCase().includes('linen pant');
                    }
                    if (isBootcutSearch) {
                        return (p.category || '').toLowerCase() === 'bootcut pants' ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'bootcut pants'));
                    }
                    if (isOfferJeansSearch) {
                        const pCatLower = (p.category || '').toLowerCase();
                        const pCatsLower = (Array.isArray(p.categories) ? p.categories : []).map(c => (c || '').toLowerCase());
                        return pCatLower.includes('offer') && pCatLower.includes('jean') ||
                            pCatsLower.some(c => c.includes('offer') && c.includes('jean')) ||
                            (p.name || '').toLowerCase().includes('offer jean');
                    }
                    if (isJeansPantSearch) {
                        const pCatLower = (p.category || '').toLowerCase();
                        const pCatsLower = (Array.isArray(p.categories) ? p.categories : []).map(c => (c || '').toLowerCase());
                        if (pCatLower.includes('offer') || pCatsLower.some(c => c.includes('offer')) || (p.name || '').toLowerCase().includes('offer jean')) {
                            return false;
                        }
                        return pCatLower === 'jeans pant' || pCatLower === 'jean pant' ||
                            pCatsLower.includes('jeans pant') || pCatsLower.includes('jean pant') ||
                            (p.name || '').toLowerCase().startsWith('jeans pant');
                    }
                    if (isBrushCottonSearch) {
                        return (p.category || '').toLowerCase().includes('brush') ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('brush'))) ||
                            (p.name || '').toLowerCase().includes('brush');
                    }
                    if (isPoloPantSearch) {
                        return (p.category || '').toLowerCase().includes('polofit') ||
                            (p.category || '').toLowerCase().includes('polo fit') ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('polofit') || (c || '').toLowerCase().includes('polo fit'))) ||
                            (p.name || '').toLowerCase().includes('polofit') ||
                            (p.name || '').toLowerCase().includes('polo fit');
                    }
                    if (isPoloTShirtSearch) {
                        return (p.category || '').toLowerCase() === 'polo t-shirt' ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'polo t-shirt')) ||
                            (p.name || '').toLowerCase().startsWith('polo t-shirt -');
                    }
                    if (isPoloOrTshirtSearch) {
                        return (p.category === 'Polo T-Shirt' || p.category === 'T-Shirts') &&
                            !(p.name || '').toLowerCase().includes('dry fit') && !(p.name || '').toLowerCase().includes('acid wash');
                    }
                    if (isPartyWearSearch) {
                        return (p.category || '').toLowerCase().includes('party') ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('party'))) ||
                            (p.name || '').toLowerCase().includes('party');
                    }
                    if (isChavaSearch) {
                        return (p.category || '').toLowerCase().includes('chava') ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('chava'))) ||
                            (p.name || '').toLowerCase().includes('chava');
                    }
                    if (isAcidWashSearch) {
                        return (p.category || '').toLowerCase().includes('acid') ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('acid')));
                    }
                    if (is3pcsTrackSearch) {
                        const hasNewTrack = inStock.some(x => x.category === 'Track Pants');
                        if (hasNewTrack) return p.category === 'Track Pants';
                        return p.category === '3pcs Track Pants' ||
                            (Array.isArray(p.categories) && p.categories.includes('3pcs Track Pants'));
                    }
                    if (isLycraShortsSearch) {
                        return ((p.category || '').toLowerCase().includes('short') || (p.name || '').toLowerCase().includes('short')) &&
                            ((p.category || '').toLowerCase().includes('lycra') || (p.name || '').toLowerCase().includes('lycra'));
                    }
                    if (isLycraTrackSearch) {
                        return !((p.category || '').toLowerCase().includes('short')) &&
                            !((p.name || '').toLowerCase().includes('short')) &&
                            ((p.category || '').toLowerCase().includes('lycra') ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('lycra'))) ||
                            (p.name || '').toLowerCase().includes('lycra'));
                    }
                    if (isPopcornTrackSearch) {
                        return (p.category || '').toLowerCase() === 'popcorn track pant' ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'popcorn track pant'));
                    }
                    if (isCargoTrackSearch) {
                        return (p.category || '').toLowerCase() === 'cargo track' ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'cargo track')) ||
                            (p.name || '').toLowerCase().startsWith('cargo track -');
                    }
                    if (isChineseCollarSearch) {
                        return (p.category || '').toLowerCase().includes('chinese') ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('chinese'))) ||
                            (p.name || '').toLowerCase().includes('chinese');
                    }
                    if (isEmbroideredSearch) {
                        return (p.category || '').toLowerCase().includes('bottom embroidery') ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('bottom embroidery'))) ||
                            (p.name || '').toLowerCase().includes('bottom embroidery');
                    }
                    if (isFifaHoodySearch) {
                        return (p.category || '').toLowerCase() === 'fifa hoody' ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'fifa hoody')) ||
                            (p.name || '').toLowerCase().startsWith('fifa hoody');
                    }
                    if (isHoodieSearch) {
                        return (p.category || '').toLowerCase().includes('hood') ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('hood'))) ||
                            (p.name || '').toLowerCase().includes('hood');
                    }
                    if (isCollarTShirtSearch) {
                        return (p.category || '').toLowerCase() === 'collar t shirt' ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'collar t shirt')) ||
                            (p.name || '').toLowerCase().startsWith('collar t shirt -');
                    }
                    if (isDoublePocketShirtSearch) {
                        return (p.category || '').toLowerCase() === 'double pocket shirt' ||
                            (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'double pocket shirt'));
                    }
                    const target = (bestCategory || '').toLowerCase().trim();
                    const pCat = (p.category || '').toLowerCase().trim();
                    const pCats = (Array.isArray(p.categories) ? p.categories : []).map(c => (c || '').toLowerCase().trim());
                    return pCat === target || pCats.includes(target) || (target.length > 3 && (pCat.includes(target) || pCats.some(c => c.includes(target))));
                })
            );
            if (categoryProducts.length === 0) {
                return buildGuidedFallbackReply(session);
            }

            // Records which category this search resolved to — both the exact subcategory
            // (bestCategory, e.g. "Cotton Pants") and its parent group ("Pants") — so a bare
            // follow-up typed right afterwards can be answered without re-asking. A bare letter
            // size ("M size" — see lib/intents.js's matchSizeQuery) only needs the parent (Shirts
            // vs T-Shirts is the only ambiguity there). A bare colour ("dark green" — see
            // lib/intents.js's matchColorQuery) needs the EXACT subcategory: Cotton Pants and Track
            // Pants share the same parent ("Pants"), so parent-only scoping would still let a
            // colour match resolve to the wrong subcategory.
            session.selectedParentCategory = getParentCategory(bestCategory);
            session.selectedSubCategory = bestCategory;

            // STEP C — a color/variant word among the search terms decides Scenario B (specific
            // product page) vs. Scenario A (generic "yes, available" + category page). A
            // mentioned-but-out-of-stock color (e.g. "stripes shirt blue" with no blue in stock)
            // still falls through to the category page instead of a dead-end "not found".
            const colorTerm = compoundColorMatch || colorTerms[0] || null;
            if (colorTerm) {
                // If the matched category itself is "White T Shirts" and the customer didn't specify
                // "with pocket" vs "without pocket", send the sample product card with the common category
                // link (supercollections.in/product-category/t-shirts-2/white-t-shirt/) so they can choose
                const normCat = (bestCategory || '').toLowerCase().replace(/[-_\s]+/g, ' ').trim();
                const hasWhiteTShirtProducts = categoryProducts.some(p => {
                    const pCat = (p.category || '').toLowerCase();
                    const pCats = (Array.isArray(p.categories) ? p.categories : []).map(c => (c || '').toLowerCase());
                    return pCat.includes('white t') || pCats.some(c => c.includes('white t'));
                });
                const isWhiteTShirtCategory = normCat === 'white t shirts' || normCat === 'white t shirt' ||
                    (hasWhiteTShirtProducts && (cleanedQ.includes('white') && (cleanedQ.includes('tshirt') || cleanedQ.includes('t shirt'))));

                if (isWhiteTShirtCategory && categoryProducts.length > 0) {
                    const isWithoutPocket = /\b(without|with\s*out|no)\s*pocket\b/i.test(query);
                    const isWithPocket = !isWithoutPocket && /\b(with\s*pocket|pocket)\b/i.test(query);

                    // Pick the newest in-stock White T-Shirt by id or image upload date
                    const newestWhiteProduct = [...categoryProducts].sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0))[0] || categoryProducts[0];

                    if (isWithoutPocket) {
                        const withoutProduct = categoryProducts.find(p => /without\s*pocket/i.test(p.name)) || newestWhiteProduct;
                        return buildSpecificProductReply(withoutProduct, products);
                    } else if (isWithPocket) {
                        const withProduct = categoryProducts.find(p => /with\s*pocket/i.test(p.name) && !/without/i.test(p.name)) || newestWhiteProduct;
                        return buildSpecificProductReply(withProduct, products);
                    } else {
                        // Customer asked for "white t shirt" generally -> send sample product card with common category link
                        const sampleProduct = newestWhiteProduct;
                        return buildSpecificProductReply(sampleProduct, products, {
                            title: '*White T Shirts*',
                            url: getCategoryUrl('white t-shirt')
                        });
                    }
                }

                // The parenthesised colour in a product's title is authoritative (see
                // extractParenColor above) — only fall back to the looser full-name/category/
                // pattern substring search (searchTermMatches) when NO product in this category
                // carries a parenthesised colour at all, so titles without that convention still work.
                const parenFiltered = categoryProducts.filter(p => {
                    const parenColor = extractParenColor(p.name);
                    return parenColor && parenColor.includes(colorTerm);
                });
                const colorFiltered = parenFiltered.length > 0
                    ? parenFiltered
                    : categoryProducts.filter(p => searchTermMatches(p, colorTerm));

                if (colorFiltered.length > 0) {
                    // Several products can still match loosely (e.g. requested "grey" hitting both
                    // a genuine grey listing and one merely mislabeled with a leftover "Grey" word)
                    // — prefer whichever one's parenthesised colour is an EXACT match to the
                    // requested term. Failing that, prefer the newest listing (getProducts orders
                    // ascending by created_at/id, so the LAST entry is the most recently added) over
                    // just taking the first/oldest of the list - e.g. "White Shirts" has several
                    // plain-named "white shirt ..." listings with no parenthesised colour at all, so
                    // a freshly added "Linen White Shirt" should win over years-old listings instead
                    // of being buried behind them.
                    const exactParenMatch = colorFiltered.find(p => extractParenColor(p.name) === colorTerm);
                    return buildSpecificProductReply(exactParenMatch || colorFiltered[colorFiltered.length - 1], products);
                }
            }

            // A no-colour search for a category with more than one in-stock listing shows every
            // listing at once (same collage + CTA the numbered subcategory-browse menu already
            // sends, e.g. Cotton Pants) instead of a single random sample photo — a customer
            // typing e.g. "dry fit t shirt" should see the whole Round Neck T-Shirts spread, not
            // one arbitrary listing's image. Only an actual single-product category still falls
            // through to the plain Scenario A single-photo reply below.
            if (categoryProducts.length > 1) {
                categoryProducts.sort((a, b) => (b.id || 0) - (a.id || 0));
                session.searchProducts = categoryProducts;
                const capSub = bestCategory.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
                const emoji = getCategoryEmoji(session.selectedParentCategory || '');
                return await prepareProductsPageResponse(session, products, `${emoji} ${capSub}`, { subCategoryDisplayName: capSub });
            }

            return buildCategoryAvailableReply(categoryProducts[0], products);
        }
        default:
            return null;
    }
}

// Extract an Order ID from free-form customer text. Supports "ORD-<digits>",
// "order #1234" / "order 1234", and a bare number (3+ digits) on its own.
function extractOrderId(rawText, skipBareNumber = false) {
    const text = (rawText || '').trim();
    if (!text) return null;

    let match = text.match(/\bORD-\d+\b/i);
    if (match) return match[0].toUpperCase();

    match = text.match(/\bWOO-(\d+)\b/i);
    if (match) return match[1];

    match = text.match(/\border\b\s*(?:id)?\s*[:#]?\s*(\d{3,})/i);
    if (match) return match[1];

    match = text.match(/#(\d{3,})/);
    if (match) return match[1];

    if (!skipBareNumber && /^\d{3,}$/.test(text)) return text;

    return null;
}

// True when the customer's text contains more than one number (e.g. "2 and 7", "2,7", "2 & 7"),
// so we can nudge them to send one at a time instead of showing a generic invalid-format error.
const hasMultipleNumbers = (text) => {
    const matches = (text || '').match(/\d+/g);
    return !!matches && matches.length > 1;
};

const MULTIPLE_NUMBERS_REPLY = `😊 Please reply with just ONE number at a time.\n\nFor example, type *2* to see that category first. Once you're done, you can type another number like *7* to browse that category too!`;

// Reply for the ACKNOWLEDGMENT intent (see ACK_REGEX in detectIntent) — a pure "Ok sir"/"Sure"/
// "Visit directly" with no real request attached.
const ACKNOWLEDGMENT_REPLY = `👍 Got it! Anything else?\n\nType *menu* to browse, or just tell me what you need! 😊`;

async function _handleSalesAssistantJS(from, userMessage, products, session) {
    const normalizedMessage = normalizeQuery(userMessage);
    const textLower = normalizedMessage.toLowerCase();

    // Ensure session properties are initialized
    session.cart = session.cart || [];
    session.state = session.state || "AWAITING_SUBCATEGORY_SELECTION";
    session.isRecommendation = session.isRecommendation || false;
    session.crossSellShown = session.crossSellShown || false;
    session.promoCategory = session.promoCategory || null;
    session.orderingQueue = session.orderingQueue || [];
    session.pendingSelections = session.pendingSelections || {};
    session.pendingOrder = session.pendingOrder || [];

    // Backward compatibility for stale recommendation states
    if (session.state === "AWAITING_RECOMMENDATION_CONFIRM" || session.state === "AWAITING_COMBO_CART_CONFIRM") {
        session.state = "AWAITING_MORE_ITEMS";
    }

    // ─── Size/Qty button replies are routed directly by the product ID embedded in the button's
    // id (size_<productId>_<SIZE>, qty_<productId>_<N>) — independent of session.state. This lets
    // two products be mid-flow (size/qty) at once without one clobbering the other, since each
    // reply unambiguously names which pendingSelections entry it belongs to. Checked before order
    // tracking / intent detection so neither can ever intercept these structured payloads.
    const sizeReplyMatch = textLower.match(/^size_(\d+)_(.+)$/);
    if (sizeReplyMatch) {
        const reply = handleSizeReply(session, sizeReplyMatch[1], sizeReplyMatch[2]);
        if (reply) return reply;
    }
    const qtyReplyMatch = textLower.match(/^qty_(\d+)_(\d+)$/);
    if (qtyReplyMatch) {
        const reply = await handleQtyReply(session, products, qtyReplyMatch[1], parseInt(qtyReplyMatch[2], 10));
        if (reply) return reply;
    }

    // ─── Order Tracking Lookup (checked EARLY, before any other intent matching) ───
    const skipBareOrderNumber = NUMERIC_INPUT_STATES.includes(session.state);
    const trackedOrderId = extractOrderId(userMessage, skipBareOrderNumber);
    if (trackedOrderId) {
        const order = await getOrderById(trackedOrderId);
        if (order) {
            const orderNumber = displayOrderId(order.id);
            if (order.status === 'confirmed') {
                return {
                    replyText: `✅ உங்கள் Order *#${orderNumber}* confirm ஆகிவிட்டது! \n\n📦 Delivery:\n• Tamil Nadu — 5-7 working days\n• Other states — 7-9 working days\n\n📲 Tracking ID உங்கள் mobile ku SMS வரும்!\n\n📞 Help: 8825325096 / 7418755096\n🕘 9 AM – 7 PM`,
                    sendImages: []
                };
            }
            return {
                replyText: `⏳ உங்கள் Order *#${orderNumber}* இன்னும் process ஆகுது!\n\nநாங்க confirm பண்ணியதும் உங்களுக்கு தெரிவிக்கிறோம் 😊\n\n📞 Help: 8825325096 / 7418755096\n🕘 9 AM – 7 PM`,
                sendImages: []
            };
        }
        return {
            replyText: `❌ Order *#${trackedOrderId}* கிடைக்கவில்லை.\n\nOrder ID சரியா இருக்கா என்று check பண்ணுங்க.\n📞 Help: 8825325096 / 7418755096\n🕘 9 AM – 7 PM`,
            sendImages: []
        };
    }

    // ─── Meaningless/random input guard ───
    // Fires before intent detection so "...", emoji-only messages, and pure-symbol strings
    // never reach looksLikeProductQuery or the SEARCH pipeline (which used to return
    // "couldn't find" for these). Matches any message with no letters, digits, or Tamil
    // characters — catches dots, ellipsis, standalone emoji, and lone punctuation. A lone
    // greeting/acknowledgment emoji (e.g. "👍", "🙏") is excluded from this guard so it reaches
    // detectIntent below and gets the proper GREETING/ACKNOWLEDGMENT reply instead of this
    // generic one.
    const _strippedForMeaningless = userMessage.trim();
    if (_strippedForMeaningless.length > 0 && !/[a-zA-Z0-9஀-௿]/.test(_strippedForMeaningless)
        && !GREETING_REGEX.test(textLower) && !ACK_REGEX.test(textLower)) {
        return {
            replyText: `👋 Hi! How can I help you?\nType *menu* to browse our collection, or tell me what you're looking for! 😊`,
            sendImages: []
        };
    }

    // ─── Social media link guard (checked before SEARCH/intent detection, after structured
    // button replies / order-tracking above so those keep first claim on the message) ─── A
    // customer pasting an Instagram/Facebook/YouTube link — with or without extra text alongside
    // it, e.g. "this one available? https://instagram.com/reel/..." — can't be resolved to a
    // product; we never attempt to parse the surrounding text, since that used to land the raw
    // URL in SEARCH as noise and either misfire on the wrong category or wrongly claim the item
    // is out of stock.
    if (SOCIAL_MEDIA_LINK_REGEX.test(userMessage)) {
        return { replyText: SOCIAL_MEDIA_LINK_REPLY, sendImages: [] };
    }

    // ─── New Intents (lib/intents.js) — checked first; falls through if no match ───
    const newIntent = await detectNewFaqIntent(textLower, session, products);
    if (newIntent) return newIntent;

    // ─── Intent Detection & Routing Layer ───
    const intentResult = detectIntent(textLower, products, session);
    if (intentResult.type !== 'UNKNOWN') {
        const intentResponse = await handleIntent(intentResult, session, products, from);
        if (intentResponse) {
            return intentResponse;
        }
    }

    // Backward compatibility variables for existing state handler below
    const intent = intentResult.type;

    let isValidSize = false;
    if (["AWAITING_SIZE_SELECTION", "AWAITING_CART_CONFIRM"].includes(session.state) && session.pendingProduct) {
        const product = session.pendingProduct;
        const availableSizes = Array.isArray(product.sizes)
            ? product.sizes.map(s => s.toLowerCase().trim())
            : String(product.sizes).toLowerCase().split(',').map(s => s.trim());
        const normalizedInput = normalizeSize(textLower);
        isValidSize = availableSizes.some(s => normalizeSize(s) === normalizedInput);
    }

    const isYesNo = ['yes', 'no', 'y', 'n', 'aama', 'illa', 'vendam', 'ok', 'okay', 'help_yes', 'help_no', 'skip'].includes(textLower);
    const hasCommas = userMessage.split(',').length >= 3;

    // Set triggers to false since explicit intents are handled by the router
    const isCheckoutTrigger = false;
    const isCategorySearch = false;
    const GREETING_WORDS = ['hi', 'hello', 'hey', 'hii', 'hiii', 'hiiii', 'helo',
        'hlo', 'vanakkam', 'வணக்கம்', 'start', 'menu', 'good morning',
        'good afternoon', 'good evening', 'sir', 'hi sir', 'hello sir'];
    const cleanedForGreeting = textLower.replace(/[^a-zA-Zஅ-ஹ\s]/g, '').trim();
    const isGreeting = GREETING_WORDS.some(g => cleanedForGreeting === g) ||
        /^h+i+\b/.test(cleanedForGreeting) ||
        cleanedForGreeting === 'hi sir' || cleanedForGreeting === 'hello sir';

    // 2. STATE-SPECIFIC HANDLERS

    // STATE: AWAITING_CANCEL_NO_CART_DECISION
    if (session.state === "AWAITING_CANCEL_NO_CART_DECISION") {
        const choice = textLower.trim();
        if (choice === 'cancel_continue_shopping' || choice.includes('continue') || choice === '1') {
            session.cart = [];
            session.orderingQueue = [];
            session.pendingSelections = {};
            session.pendingOrder = [];
            session.pendingProduct = null;
            session.selectedSize = null;
            session.selectedColor = null;
            session.searchProducts = [];
            session.isRecommendation = false;
            session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
            session.cartCrossSellShown = false;
            session.fromCrossSell = false;
            session.selectedSubCategory = null;
            session.lastRecommendation = null;
            session.awaitingRecommendationResponse = false;
            session.awaitingCartAdditionConfirmation = false;

            return goToTopCategoryMenu(session, products, "👋 Welcome back! Please select a category to start shopping:");
        } else if (choice === 'cancel_exit_shopping' || choice.includes('exit') || choice === '2') {
            return {
                replyText: "Thank you for visiting! Have a great day! 😊",
                sendImages: [],
                shouldDeleteSession: true
            };
        } else {
            return {
                sendButtons: {
                    body: `Shopping cancelled.`,
                    buttons: [
                        { id: 'cancel_continue_shopping', title: '🛍️ Continue Shopping' },
                        { id: 'cancel_exit_shopping', title: '❌ Exit' }
                    ]
                },
                sendImages: []
            };
        }
    }

    // STATE: AWAITING_CANCEL_PENDING_DECISION
    if (session.state === "AWAITING_CANCEL_PENDING_DECISION") {
        const choice = textLower.trim();
        if (choice === 'cancel_continue_shopping' || choice.includes('continue') || choice === '1') {
            session.orderingQueue = [];
            session.pendingSelections = {};
            session.pendingOrder = [];
            session.pendingProduct = null;
            session.selectedSize = null;
            session.selectedColor = null;
            session.searchProducts = [];
            session.isRecommendation = false;
            session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
            session.cartCrossSellShown = false;
            session.fromCrossSell = false;
            session.selectedSubCategory = null;
            session.lastRecommendation = null;
            session.awaitingRecommendationResponse = false;
            session.awaitingCartAdditionConfirmation = false;

            return goToTopCategoryMenu(session, products, "Sure! 😊 Keep shopping and add more items to your cart:");
        } else if (choice === 'cancel_checkout' || choice.includes('checkout') || choice === '2') {
            session.fromCrossSell = false;
            return await startCheckout(session, from, products);
        } else if (choice === 'cancel_clear_exit' || choice.includes('clear') || choice === '3') {
            session.cart = [];
            session.orderingQueue = [];
            session.pendingSelections = {};
            session.pendingOrder = [];
            return {
                replyText: "Your cart has been cleared. Goodbye! 😊",
                sendImages: [],
                shouldDeleteSession: true
            };
        } else {
            let cartSummary = `🛒 *Pending Items in Cart:*\n\n`;
            session.cart.forEach((item, i) => {
                cartSummary += `${i + 1}. ${item.color ? item.color + ' ' : ''}${item.product || item.name} (${item.size}) - Qty: ${item.qty || 1} - ₹${Number(item.price) * (item.qty || 1)}\n`;
            });
            const cartTotal = session.cart.reduce((sum, item) => sum + Number(item.price) * (item.qty || 1), 0);
            cartSummary += `\n💰 Total: ₹${cartTotal}\n\n`;

            return {
                sendButtons: {
                    body: `⚠️ *You have items pending in your cart.*\n\n${cartSummary}Would you like to checkout, continue shopping, or clear the cart and exit?`,
                    buttons: [
                        { id: 'cancel_continue_shopping', title: '🛍️ Continue Shopping' },
                        { id: 'cancel_checkout', title: '🛒 Checkout' },
                        { id: 'cancel_clear_exit', title: '❌ Clear Cart & Exit' }
                    ]
                },
                sendImages: []
            };
        }
    }

    // STATE: AWAITING_PENDING_CART_DECISION
    if (session.state === "AWAITING_PENDING_CART_DECISION") {
        const lowerInput = textLower.trim();
        const isCheckout = lowerInput === "checkout" || lowerInput === "complete" || lowerInput === "1" || lowerInput === "1️⃣" || lowerInput.includes("checkout") || lowerInput.includes("complete") || lowerInput.includes("order");
        const isContinue = lowerInput === "continue" || lowerInput === "shop" || lowerInput === "2" || lowerInput === "2️⃣" || lowerInput.includes("continue") || lowerInput.includes("shop");
        const isClear = lowerInput === "clear" || lowerInput === "cancel" || lowerInput === "delete" || lowerInput === "3" || lowerInput === "3️⃣" || lowerInput.includes("clear") || lowerInput.includes("cancel") || lowerInput.includes("delete");

        if (isCheckout) {
            session.crossSellShown = true;
            session.cartCrossSellShown = true;
            return await startCheckout(session, from, products);
        } else if (isContinue) {
            session.fromCrossSell = false;
            session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
            session.cartCrossSellShown = false;

            return goToTopCategoryMenu(session, products, "Sure! 😊 Please select a category to continue:");
        } else if (isClear) {
            session.cart = [];
            session.pendingProduct = null;
            session.selectedSize = null;
            session.searchProducts = [];
            session.isRecommendation = false;
            session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
            session.cartCrossSellShown = false;
            session.fromCrossSell = false;

            return goToTopCategoryMenu(session, products, "Your cart has been cleared. 😊");
        } else if (!isGreeting && !isCategorySearch && !isCheckoutTrigger) {
            return {
                sendButtons: {
                    body: `⚠️ Invalid option. You have an unfinished order in your cart. Please select whether to complete or cancel your order:`,
                    buttons: [
                        { id: 'checkout', title: '🛒 CHECKOUT' },
                        { id: 'continue', title: '🛍️ CONTINUE' },
                        { id: 'clear', title: '❌ CLEAR' }
                    ]
                },
                sendImages: []
            };
        }
    }

    // STATE: AWAITING_POST_ADD_TO_CART_DECISION
    if (session.state === "AWAITING_POST_ADD_TO_CART_DECISION") {
        const choice = textLower.trim();
        if (choice === "choose_same_cat" || choice.includes("same") || choice === "1") {
            session.state = "AWAITING_MODEL_SELECTION";
            session.fromCrossSell = false;
            session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
            session.cartCrossSellShown = false;
            const label = session.selectedSubCategory || "Products";
            return await prepareProductsPageResponse(session, products, label);
        } else if (choice === "continue_diff_cat" || choice.includes("other") || choice.includes("diff") || choice === "2") {
            session.pendingProduct = null;
            session.selectedSize = null;
            session.fromCrossSell = false;
            session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
            session.cartCrossSellShown = false;
            return goToTopCategoryMenu(session, products);
        } else if (choice === "cart_summary" || choice.includes("checkout") || choice === "3") {
            session.cartCrossSellShown = true;
            return await showCartSummaryWithCrossSell(session, products);
        } else {
            return {
                replyText: `⚠️ Invalid option. Please choose one of the options below:`,
                sendButtons: {
                    body: `What would you like to do next?`,
                    buttons: [
                        { id: 'choose_same_cat', title: '🔄 Same Category' },
                        { id: 'continue_diff_cat', title: '🛍️ Other Category' },
                        { id: 'cart_summary', title: '🛒 Checkout' }
                    ]
                },
                sendImages: []
            };
        }
    }

    // STATE: AWAITING_CART_SUMMARY_DECISION
    if (session.state === "AWAITING_CART_SUMMARY_DECISION") {
        const choice = textLower.trim();
        const isShopMatches = choice === "view_matches" || choice === "shop_matches" || choice.includes("match") || (session.crossSellOptionAvailable && choice === "1");
        const isShopMore = choice === "shop_more" || choice.includes("more") || (!session.crossSellOptionAvailable && choice === "1") || choice === "shop more";

        if (isShopMatches) {
            // Navigate to subcategory list for the promo category (e.g. Pants → Formal Pant, Cargo Pant...)
            const promoCategory = session.crossSellPromoCategory || 'Pants';

            // Mark crossSellShown as true so they won't see recommendations again
            session.crossSellShown = true;
            session.cartCrossSellShown = true;
            session.crossSellOptionAvailable = false;

            const subcategoryCounts = {};
            products.forEach(p => {
                if (Number(p.stock) > 0 && getParentCategory(p.category) === promoCategory) {
                    const sub = p.category || 'General';
                    subcategoryCounts[sub] = (subcategoryCounts[sub] || 0) + 1;
                }
            });

            const subs = Object.keys(subcategoryCounts).filter(sub => subcategoryCounts[sub] > 0);
            subs.sort((a, b) => a.localeCompare(b));

            if (subs.length === 0) {
                return await startCheckout(session, from, products);
            }

            session.fromCrossSell = true;
            session.selectedParentCategory = promoCategory;

            // If only 1 subcategory, skip the list and go directly to that subcategory — through
            // the same collage + "Shop [Category]" CTA flow every other subcategory selection
            // uses (passing ctaOptions), not the old full product-cards list.
            if (subs.length === 1) {
                const selectedSub = subs[0];
                const matched = products.filter(p => Number(p.stock) > 0 && productMatchesSubCategory(p, selectedSub));
                if (matched.length > 0) {
                    session.selectedSubCategory = selectedSub;
                    session.state = "AWAITING_SUBCATEGORY_SELECTION";
                    session.searchProducts = matched;
                    const emoji = getCategoryEmoji(promoCategory);
                    const capSub = selectedSub.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
                    return await prepareProductsPageResponse(session, products, `${emoji} ${capSub}`, { subCategoryDisplayName: capSub });
                }
            }

            session.subCategories = subs;
            session.state = "AWAITING_SUBCATEGORY_SELECTION";
            return makeSubcategoriesListResponse(subs, subcategoryCounts, promoCategory);
        } else if (isShopMore) {
            session.pendingProduct = null;
            session.selectedSize = null;
            session.fromCrossSell = false;
            return goToTopCategoryMenu(session, products);
        } else if (choice === "continue_checkout" || choice.includes("checkout") || choice.includes("continue") || choice === "2") {
            session.fromCrossSell = false;
            return await startCheckout(session, from, products);
        } else if (choice === "cancel_order" || choice.includes("cancel") || choice === "3") {
            session.cart = [];
            session.orderingQueue = [];
            session.pendingSelections = {};
            session.pendingOrder = [];
            session.pendingProduct = null;
            session.selectedSize = null;
            session.fromCrossSell = false;
            session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
            session.cartCrossSellShown = false;
            return goToTopCategoryMenu(session, products, "Your order has been cancelled. Please select a category to continue shopping:");
        } else {
            const buttons = session.crossSellShown ? [
                { id: 'shop_more', title: '🛍️ Shop More' },
                { id: 'continue_checkout', title: '🛒 Checkout' },
                { id: 'cancel_order', title: '❌ Cancel' }
            ] : [
                { id: 'view_matches', title: `🛍️ Shop ${session.crossSellPromoCategory || 'Pants'}` },
                { id: 'continue_checkout', title: '🛒 Checkout' },
                { id: 'cancel_order', title: '❌ Cancel' }
            ];
            return {
                replyText: `⚠️ Invalid option. Please select an option:`,
                sendButtons: {
                    body: `Select option:`,
                    buttons
                },
                sendImages: []
            };
        }
    }

    // STATE: AWAITING_HELP_CONFIRM
    if (session.state === "AWAITING_HELP_CONFIRM") {
        const yesKeywords = ['yes', 'aama', 'help_yes', 'y', 'aam', 'ok', 'okay', 'sari', 'sari bro', 'saree', 'sari da', 'seri', 'seri bro', 'seri da', 'aama bro'];
        const noKeywords = ['no', 'help_no', 'n', 'illai', 'illa', 'vendam', 'ethum venam', 'no bro', 'nothing', 'no thanks', 'no thank you'];

        if (yesKeywords.includes(textLower) || textLower.includes('yes') || textLower.includes('aama') || textLower.includes('sari') || textLower.includes('seri')) {
            return goToTopCategoryMenu(session, products);
        } else if (noKeywords.includes(textLower) || textLower.includes('no') || textLower.includes('illa') || textLower.includes('vendam')) {
            session.subCategories = null;
            session.selectedParentCategory = null;
            session.state = "AWAITING_TOP_CATEGORY_SELECTION";
            session.pendingProduct = null;
            session.selectedSize = null;
            return {
                replyText: "🙏 Thank you for supporting Super Collections! ❤️ Feel free to message us anytime. 😊",
                sendImages: []
            };
        } else {
            session.subCategories = null;
            session.selectedParentCategory = null;
            session.state = "AWAITING_TOP_CATEGORY_SELECTION";
        }
    }

    // STATE: AWAITING_CHECKOUT_USE_SAVED_ADDRESS
    if (session.state === "AWAITING_CHECKOUT_USE_SAVED_ADDRESS") {
        const choice = textLower.trim();
        if (choice === "use_saved_yes" || choice.includes("yes") || choice === "1") {
            session.state = "AWAITING_ORDER_CONFIRMATION";
            return await getStatePrompt(session, products);
        } else {
            session.state = "AWAITING_CHECKOUT_NAME";
            session.orderDetails = { customerName: '', customerPhone: '', customerAddress: '', paymentMethod: 'UPI' };
            return {
                replyText: "👤 Please enter your *Full Name*:",
                sendImages: []
            };
        }
    }

    // STATE: AWAITING_CHECKOUT_NAME
    if (session.state === "AWAITING_CHECKOUT_NAME") {
        session.orderDetails = session.orderDetails || {};
        session.orderDetails.customerName = userMessage.trim();
        session.state = "AWAITING_CHECKOUT_PHONE";

        return {
            sendButtons: {
                body: `👤 Name: *${session.orderDetails.customerName}*\n\n📞 Please enter your *Mobile Number* or choose to use your current WhatsApp number:`,
                buttons: [
                    { id: 'use_current_phone', title: '📱 Use Current Number' }
                ]
            },
            sendImages: []
        };
    }

    // STATE: AWAITING_CHECKOUT_PHONE
    if (session.state === "AWAITING_CHECKOUT_PHONE") {
        session.orderDetails = session.orderDetails || {};
        const choice = textLower.trim();
        if (choice === "use_current_phone" || choice.includes("use current")) {
            session.orderDetails.customerPhone = from;
        } else {
            const cleanedNum = choice.replace(/\D/g, '');
            if (cleanedNum.length < 10) {
                return {
                    replyText: "⚠️ Invalid mobile number. Please enter a valid 10-digit mobile number:",
                    sendImages: []
                };
            }
            session.orderDetails.customerPhone = userMessage.trim();
        }
        session.state = "AWAITING_CHECKOUT_PINCODE";
        return {
            replyText: "📍 Please enter your 6-digit *Delivery Pincode* (e.g. 642126):",
            sendImages: []
        };
    }

    // STATE: AWAITING_CHECKOUT_PINCODE
    if (session.state === "AWAITING_CHECKOUT_PINCODE") {
        session.orderDetails = session.orderDetails || {};
        const choice = textLower.trim().replace(/\s/g, '');
        if (!/^\d{6}$/.test(choice)) {
            return {
                replyText: "⚠️ Invalid Pincode. Please enter a valid 6-digit Pincode (e.g., 642126):",
                sendImages: []
            };
        }
        session.orderDetails.pincode = choice;
        session.state = "AWAITING_CHECKOUT_ADDRESS";
        return {
            replyText: "🏠 Please enter your *Delivery Address* (Door No, Street Name, Area/City):",
            sendImages: []
        };
    }

    // STATE: AWAITING_CHECKOUT_ADDRESS
    if (session.state === "AWAITING_CHECKOUT_ADDRESS") {
        session.orderDetails = session.orderDetails || {};
        session.orderDetails.customerAddress = userMessage.trim() + ", Pin: " + (session.orderDetails.pincode || '');
        session.state = "AWAITING_ORDER_CONFIRMATION";
        return await getStatePrompt(session, products);
    }

    // STATE: AWAITING_TOP_CATEGORY_SELECTION (expects 1-7 from the simplified top-category quick
    // menu — see TOP_CATEGORY_MENU_NAMES/goToTopCategoryMenu). Routes straight into the same
    // Scenario A "Yes, available" reply (buildCategoryAvailableReply) used for category-level
    // search matches elsewhere, instead of a follow-up numbered subcategory list. Accepts several
    // numbers at once (e.g. "1,2 & 3") and acts on the first — isNumbersOnlyText requires the
    // WHOLE message to be numbers+separators, so this never hijacks an order-ID lookup like "4406".
    if (session.state === "AWAITING_TOP_CATEGORY_SELECTION" && isNumbersOnlyText(textLower)) {
        const menuNumbers = extractMenuNumbers(textLower).filter(n => n >= 1 && n <= TOP_CATEGORY_MENU_NAMES.length);
        if (menuNumbers.length === 0) {
            return {
                replyText: `⚠️ Invalid selection. Please choose a category number from 1 to ${TOP_CATEGORY_MENU_NAMES.length}. 😊`,
                sendImages: []
            };
        }
        const categoryName = TOP_CATEGORY_MENU_NAMES[menuNumbers[0] - 1];
        const sampleProduct = findSampleProductForTopCategory(categoryName, products);
        if (!sampleProduct) {
            return buildGuidedFallbackReply(session);
        }
        const reply = buildCategoryAvailableReply(sampleProduct, products);
        if (menuNumbers.length > 1) {
            reply.replyText = MULTIPLE_CATEGORY_NOTE;
        }
        return reply;
    }

    // STATE: AWAITING_SUBCATEGORY_SELECTION (expects a number)
    // Only treat this as a real menu reply when a subcategory list was actually shown — a freshly
    // reset/idle session (e.g. right after checkout) defaults to this state with no list behind it,
    // and a stray number there should fall through to the generic fallback, not a stale "1 to 1" error.
    // Accepts several numbers at once (e.g. "1,2 & 3") and acts on the first — isNumbersOnlyText
    // requires the WHOLE message to be numbers+separators, so this never hijacks an order-ID
    // lookup like "4406" (that's handled separately, much earlier, regardless of session.state).
    if (session.state === "AWAITING_SUBCATEGORY_SELECTION" && isNumbersOnlyText(textLower) && Array.isArray(session.subCategories) && session.subCategories.length > 0) {
        const menuNumbers = extractMenuNumbers(textLower).filter(n => n >= 1 && n <= session.subCategories.length);
        if (menuNumbers.length > 0) {
            const idx = menuNumbers[0] - 1;
            const selectedSub = session.subCategories[idx];
            const matched = products.filter(p => Number(p.stock) > 0 && productMatchesSubCategory(p, selectedSub));

            if (matched.length > 0) {
                session.selectedSubCategory = selectedSub;
                session.selectedParentCategory = session.selectedParentCategory || getParentCategory(selectedSub);
                session.searchProducts = matched;

                // Every subcategory — regardless of match count — goes through the same
                // collage + "Shop [Category]" CTA flow. A single-match shortcut into the old
                // size/qty/cart flow used to live here; removed for the same reason as the
                // matching shortcut in enterSubCategoryByIndex above.
                session.state = "AWAITING_SUBCATEGORY_SELECTION";
                const emoji = getCategoryEmoji(session.selectedParentCategory || '');
                const capSub = selectedSub.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');

                const response = await prepareProductsPageResponse(session, products, `${emoji} ${capSub}`, { subCategoryDisplayName: capSub });
                if (menuNumbers.length > 1) {
                    response.replyText = MULTIPLE_CATEGORY_NOTE;
                }
                return response;
            } else {
                return buildGuidedFallbackReply(session);
            }
        } else {
            const max = session.subCategories?.length || 1;
            return {
                replyText: `⚠️ Invalid selection. Please choose a subcategory number from 1 to ${max}. 😊`,
                sendImages: []
            };
        }
    }

    // STATE: AWAITING_MODEL_SELECTION (expects a number or multiple numbers)
    if (session.state === "AWAITING_MODEL_SELECTION") {
        const selections = parseProductSelections(textLower);
        if (selections.length > 0) {
            const maxVal = session.searchProducts?.length || 0;
            const validSelections = selections.filter(idx => idx >= 1 && idx <= maxVal);

            if (validSelections.length > 0) {
                const newProducts = validSelections.map(idx => session.searchProducts[idx - 1]);
                return await enqueueProductsForOrdering(session, products, newProducts);
            } else {
                // The number didn't match a product on this list — it might still be a valid
                // category number from the main flat subcategory menu (e.g. customer is viewing
                // "Five Sleeve T Shirt" products but types "12", which is actually a different
                // category like "Polo T-shirts (pocket)"). Jump straight into that category.
                if (selections.length === 1) {
                    const allSubs = getAllSubCategoriesList(products);
                    const categoryJump = await enterSubCategoryByIndex(session, products, selections[0] - 1, allSubs);
                    if (categoryJump) return categoryJump;
                }

                // No real product list behind this state (stale/idle session) — don't show a
                // fabricated "1 to 1" range, fall back to the friendly generic reply instead.
                if (maxVal === 0) {
                    return buildGuidedFallbackReply(session);
                }

                return {
                    replyText: `⚠️ Invalid selection. Please choose a product number from 1 to ${maxVal}. 😊`,
                    sendImages: []
                };
            }
        }
    }

    // STATE: AWAITING_PRODUCT_SIZE / AWAITING_PRODUCT_QTY (typed input, e.g. "M" or "3" — no
    // product ID attached, unlike size_<id>_<value>/qty_<id>_<value> button replies which are
    // routed earlier in the function instead).
    //
    // session.state alone can't disambiguate which step to apply a typed reply to when two
    // products are pending in *different* steps at once (e.g. product A is awaiting qty while
    // product B, selected afterwards, is still awaiting size) — session.state only ever holds one
    // value. So both states are handled in one place, keyed off the most-recently-touched pending
    // entry's *own* step rather than session.state.
    if (session.state === "AWAITING_PRODUCT_SIZE" || session.state === "AWAITING_PRODUCT_QTY") {
        const entry = resolveTypedPendingEntry(session, textLower.trim());
        if (!entry) {
            return goToTopCategoryMenu(session, products, "Something went wrong. Let's restart.");
        }

        if (entry.step === 'AWAITING_PRODUCT_SIZE') {
            return applySizeSelection(session, entry, textLower.trim());
        }

        const typedQty = parseInt(textLower.trim(), 10);
        if (isNaN(typedQty) || typedQty <= 0 || typedQty >= 100) {
            session.state = entry.step;
            return {
                replyText: `⚠️ Invalid quantity. Please select a quantity from the list or type a number:`,
                ...renderQtyPrompt(entry)
            };
        }

        return await applyQtySelection(session, products, entry, typedQty);
    }

    // STATE: AWAITING_ORDER_CONFIRMATION
    if (session.state === "AWAITING_ORDER_CONFIRMATION") {
        const choice = textLower.trim();
        const isConfirm = choice === "1" || choice === "confirm" || choice === "confirm_order_yes" || choice.includes("confirm") || choice.includes("yes");
        const isModify = choice === "modify" || choice === "confirm_order_modify" || choice.includes("modify");
        const isCancel = choice === "2" || choice === "cancel" || choice === "confirm_order_cancel" || choice.includes("cancel") || choice === "3" || choice.includes("no");

        if (isConfirm) {
            session.isOrderConfirmed = true;
            return {
                sendImages: [],
                isOrderConfirmed: true,
                orderDetails: session.orderDetails
            };
        } else if (isModify) {
            session.cart = [];
            session.orderingQueue = [];
            session.pendingSelections = {};
            session.pendingOrder = [];
            session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
            session.cartCrossSellShown = false;

            return goToTopCategoryMenu(session, products, "Let's modify your order. Please select a category to continue shopping:");
        } else if (isCancel) {
            session.cart = [];
            session.orderingQueue = [];
            session.pendingSelections = {};
            session.pendingOrder = [];
            session.subCategories = null;
            session.selectedParentCategory = null;
            session.state = "AWAITING_TOP_CATEGORY_SELECTION";

            return { replyText: "Your order is cancelled", sendImages: [] };
        } else {
            return {
                replyText: `⚠️ Invalid response. Please confirm or cancel your order using the buttons below.`,
                sendButtons: {
                    body: `Is this information correct?`,
                    buttons: [
                        { id: 'confirm_order_yes', title: '✅ Yes, Place Order' },
                        { id: 'confirm_order_cancel', title: '❌ Cancel' }
                    ]
                },
                sendImages: []
            };
        }
    }

    // STATE: AWAITING_RECOMMENDATION_CHOICE
    if (session.state === "AWAITING_RECOMMENDATION_CHOICE") {
        const choiceText = textLower.trim();
        const isShowMore = choiceText === 'show_more_recs' || choiceText.includes('show more') || choiceText === 'showmore';

        if (isShowMore) {
            session.recommendationIndex = (session.recommendationIndex || 0) + 2;
            return await prepareRecommendationResponse(session, products);
        }

        const isNum = /^[1-9][0-9]?$/.test(choiceText);
        if (isNum) {
            const selectedNum = parseInt(choiceText, 10);
            const idx = session.recommendationIndex || 0;
            const pool = session.recommendationPool || [];

            let selectedProductId = null;
            if (selectedNum === idx + 1) {
                selectedProductId = pool[idx];
            } else if (selectedNum === idx + 2) {
                selectedProductId = pool[idx + 1];
            }

            if (selectedProductId) {
                const product = products.find(p => p.id === selectedProductId);
                if (product) {
                    session.isRecommendation = true;
                    return await enqueueProductsForOrdering(session, products, [product]);
                }
            }
        }

        const isSkip = ['skip', 'no', 'n', 'illa', 'vendam', 'cancel', 'exit'].some(w => choiceText.includes(w));
        if (isSkip) {
            session.pendingProduct = null;
            session.selectedSize = null;
            session.isRecommendation = false;
            session.fromCrossSell = false;
            return await showCartSummaryWithCrossSell(session, products);
        }

        const idx = session.recommendationIndex || 0;
        const pool = session.recommendationPool || [];
        const validOptions = `${idx + 1}, ${idx + 2}`;
        let errorMsg = `⚠️ Invalid selection. Please choose a valid match number (${validOptions}).`;
        if (idx + 3 <= pool.length) {
            errorMsg += ` Or type *SHOW MORE* for other options.`;
        }
        return {
            replyText: errorMsg,
            sendImages: []
        };
    }

    // STATE: AWAITING_SIZE_SELECTION
    if (session.state === "AWAITING_SIZE_SELECTION" && session.pendingProduct) {
        const product = session.pendingProduct;

        // Check recommendation skip
        if (session.isRecommendation && (textLower === 'skip' || textLower === 'no' || textLower === 'n' || textLower === 'illa' || textLower === 'vendam')) {
            session.pendingProduct = null;
            session.selectedSize = null;
            session.isRecommendation = false;
            session.state = "AWAITING_MORE_ITEMS";
            return {
                sendButtons: {
                    body: `Would you like to continue shopping?`,
                    buttons: [
                        { id: 'yes', title: '🛍️ YES' },
                        { id: 'no_checkout', title: '🛒 NO - Checkout' }
                    ]
                },
                sendImages: []
            };
        }

        const availableSizes = Array.isArray(product.sizes)
            ? product.sizes.map(s => s.toLowerCase().trim())
            : String(product.sizes).toLowerCase().split(',').map(s => s.trim());

        const normalizedInput = normalizeSize(textLower);
        const matchedSize = availableSizes.find(s => normalizeSize(s) === normalizedInput);

        if (matchedSize) {
            session.selectedSize = matchedSize.toUpperCase();
            session.state = "AWAITING_CART_CONFIRM";
            return {
                sendButtons: {
                    body: `✅ ${product.name} - ${session.selectedSize}\n\nWould you like to add this item to your cart?`,
                    buttons: [
                        { id: 'yes', title: '✅ YES' },
                        { id: 'no', title: '❌ NO' }
                    ]
                },
                selectedSize: session.selectedSize
            };
        } else {
            const sizeList = Array.isArray(product.sizes) ? product.sizes.join(', ') : product.sizes;
            let errorText = `❌ We didn't recognize that as a valid size.\n\nAvailable sizes:\n${sizeList}`;
            if (session.isRecommendation) {
                errorText += `\n\nReply with a size or type "skip" to skip.`;
            }
            return {
                replyText: errorText,
                sendImages: []
            };
        }
    }

    // STATE: AWAITING_CART_CONFIRM
    if (session.state === "AWAITING_CART_CONFIRM" && session.pendingProduct) {
        const product = session.pendingProduct;

        // Check if the user typed a size to change/update their selection!
        const availableSizes = Array.isArray(product.sizes)
            ? product.sizes.map(s => s.toLowerCase().trim())
            : String(product.sizes).toLowerCase().split(',').map(s => s.trim());
        const normalizedInput = normalizeSize(textLower);
        const matchedSize = availableSizes.find(s => normalizeSize(s) === normalizedInput);

        if (matchedSize) {
            session.selectedSize = matchedSize.toUpperCase();
            return {
                sendButtons: {
                    body: `✅ ${product.name} - ${session.selectedSize}\n\nWould you like to add this item to your cart?`,
                    buttons: [
                        { id: 'yes', title: '✅ YES' },
                        { id: 'no', title: '❌ NO' }
                    ]
                },
                selectedSize: session.selectedSize
            };
        }

        if (textLower === "yes" || textLower === "y" || textLower === "aama" || textLower === "add" || textLower === "ok" || textLower === "add cart") {
            session.cart.push({
                id: product.id,
                name: product.name,
                price: Number(product.price),
                color: product.color,
                size: session.selectedSize
            });

            const isRec = session.isRecommendation;
            session.isRecommendation = false;
            session.pendingProduct = null;
            session.selectedSize = null;

            if (isRec) {
                session.state = "AWAITING_MORE_ITEMS";
                return {
                    sendButtons: {
                        body: `✅ Item added to cart successfully.\n\nWould you like to continue shopping?`,
                        buttons: [
                            { id: 'yes', title: '🛍️ YES' },
                            { id: 'no_checkout', title: '🛒 NO - Checkout' }
                        ]
                    },
                    sendImages: [],
                    cart: session.cart
                };
            }

            if (session.crossSellShown) {
                // If promo teaser already shown once, do not suggest again
                session.state = "AWAITING_MORE_ITEMS";
                return {
                    sendButtons: {
                        body: `✅ Item added to cart successfully.\n\nWould you like to continue shopping?`,
                        buttons: [
                            { id: 'yes', title: '🛍️ YES' },
                            { id: 'no_checkout', title: '🛒 NO - Checkout' }
                        ]
                    },
                    sendImages: [],
                    cart: session.cart
                };
            }

            const uniqueProducts = [...new Map(products.map(p => [p.id, p])).values()];
            const excludedIds = session.cart.map(item => item.id);
            const offer = getCrossSellOffer(product, uniqueProducts, excludedIds);
            let promoCategory = offer?.promoCategory || 'Pants';
            const offerLabel = offer?.offerLabel || 'Matching Styles';
            const candidates = offer?.candidates || [];

            session.promoCategory = promoCategory;

            if (candidates.length === 0) {
                session.state = "AWAITING_MORE_ITEMS";
                return {
                    sendButtons: {
                        body: `✅ Item added to cart successfully.\n\nWould you like to continue shopping?`,
                        buttons: [
                            { id: 'yes', title: '🛍️ YES' },
                            { id: 'no_checkout', title: '🛒 NO - Checkout' }
                        ]
                    },
                    sendImages: [],
                    cart: session.cart
                };
            }

            // Score and sort candidates by color and style compatibility
            const sortedCandidates = candidates
                .map(p => ({ product: p, score: getRecommendationScore(product, p, uniqueProducts) }))
                .sort((a, b) => b.score - a.score)
                .map(item => item.product);

            // Randomly pick 4 from the top 8 scored recommendations for variety
            let promoCandidates = pickRandomTopCandidates(sortedCandidates);

            // Validation: Ensure unique product IDs inside collage
            if (new Set(promoCandidates.map(p => p.id)).size !== promoCandidates.length) {
                const uniquePromoCandidates = [];
                const seenIds = new Set();
                for (const p of promoCandidates) {
                    if (!seenIds.has(p.id)) {
                        seenIds.add(p.id);
                        uniquePromoCandidates.push(p);
                    }
                }
                promoCandidates = uniquePromoCandidates;
            }

            let collageUrl = null;
            if (promoCandidates.length > 1) {
                // Generate collage with unique products (2, 3, or 4 products). Do not duplicate slots.
                collageUrl = await createPromoCollage(promoCandidates, uniqueProducts);
            } else if (promoCandidates.length === 1) {
                // Show single product image only. Do NOT create collage.
                collageUrl = getProductImageUri(promoCandidates[0], uniqueProducts);
            }

            session.subCategories = null;
            session.selectedParentCategory = null;
            session.state = "AWAITING_TOP_CATEGORY_SELECTION";
            session.pendingProduct = null;
            session.selectedSize = null;
            session.isRecommendation = false;
            session.crossSellShown = true;
            session.cartCrossSellShown = true;

            const addedName = `${product.color ? product.color + ' ' : ''}${product.name}`;

            let promoEmoji = '🛍️';
            if (promoCategory === 'Shirts') promoEmoji = '👕';
            if (promoCategory === 'Pants' || promoCategory === 'Jeans') promoEmoji = '👖';
            if (promoCategory === 'T-Shirts') promoEmoji = '👕';
            if (promoCategory === 'Shorts') promoEmoji = '🩳';

            const promoKeyword = promoCategory.toUpperCase();

            let bodyText = `✅ *${addedName}* added to cart.\n\n`;
            bodyText += `🔥 Special Offer!\n`;
            bodyText += `Matching Collection Available`;

            return {
                sendButtons: {
                    body: bodyText,
                    buttons: [
                        { id: promoKeyword, title: `${promoEmoji} VIEW ${promoKeyword}` },
                        { id: 'CHECKOUT', title: '🛒 CHECKOUT' }
                    ]
                },
                sendImages: collageUrl ? [{ url: collageUrl, caption: `${promoCategory} trending collection` }] : [],
                cart: session.cart
            };
        } else if (textLower === "no" || textLower === "n" || textLower === "illai") {
            session.isRecommendation = false;
            session.pendingProduct = null;
            session.selectedSize = null;
            session.state = "AWAITING_MORE_ITEMS";
            return {
                sendButtons: {
                    body: `Item was not added to your cart.\n\nWould you like to continue shopping?`,
                    buttons: [
                        { id: 'yes', title: '🛍️ YES' },
                        { id: 'no_checkout', title: '🛒 NO - Checkout' }
                    ]
                },
                sendImages: []
            };
        } else if (!isGreeting && !isCategorySearch && !isCheckoutTrigger) {
            return {
                replyText: `⚠️ Invalid response. Please reply with YES or NO. 😊`,
                sendImages: []
            };
        }
    }

    // STATE: AWAITING_MORE_ITEMS
    if (session.state === "AWAITING_MORE_ITEMS") {
        if (textLower === "yes" || textLower === "y" || textLower === "aama") {
            const cartCount = session.cart.length;
            const cartTotal = session.cart.reduce((sum, i) => sum + Number(i.price), 0);

            return goToTopCategoryMenu(session, products, `Great! 😊 You have ${cartCount} item(s) in your cart (Total: ₹${cartTotal}).`);
        } else if (textLower === "no" || textLower === "n" || textLower === "illai" || textLower === "checkout" || textLower === "no_checkout") {
            return await startCheckout(session, from, products);
        } else if (!isGreeting && !isCategorySearch && !isCheckoutTrigger) {
            return {
                replyText: `⚠️ Invalid response. Please reply with YES or NO. 😊`,
                sendImages: []
            };
        }
    }

    // 3. GLOBAL HANDLERS (when not handled by active states)

    // ACKNOWLEDGEMENT HANDLER
    const ACK_LIST = [
        'ok', 'okay', 'otay', 'ok bro', 'ok anna', 'okey', 'ok da',
        'k', 'kk', 'hmm', 'hm', 'mm', 'mmm', 'oh ok', 'oh okay',
        'fine', 'fine bro', 'sure', 'sure bro', 'sure da',
        'thanks', 'thank you', 'thx', 'ty', 'thank u', 'thanks bro', 'thank you bro',
        'nandri', 'romba thanks', 'super thanks',
        'noted', 'got it', 'understood',
        'sari', 'sari bro', 'sari da', 'seri', 'seri bro', 'seri da', 'saree',
        '👍', '👌', '✅', '🙏', '😊'
    ];
    const isAck = ACK_LIST.includes(textLower)
        || /^[👍👌✅🙏]+$/.test(textLower)
        || (textLower.startsWith('👍') && textLower.length <= 5)
        || (textLower.startsWith('👌') && textLower.length <= 5)
        || (textLower.includes('thanks') && textLower.length <= 20)
        || (textLower.includes('nandri') && textLower.length <= 20);

    if (isAck) {
        session.state = "AWAITING_HELP_CONFIRM";
        return {
            sendButtons: {
                body: "Would you like any further assistance? 😊",
                buttons: [
                    { id: 'help_yes', title: '✅ YES' },
                    { id: 'help_no', title: '❌ NO' }
                ]
            },
            sendImages: []
        };
    }

    // COMPLAINT HANDLER
    if (intent === 'COMPLAINT' || (session.complaintMode && intent !== 'GREETING')) {
        session.complaintMode = true;
        if (textLower.includes('wrong') || textLower.includes('vera colour') || textLower.includes('vera color') || textLower.includes('wrong colour') || textLower.includes('wrong color') || textLower.includes('wrong item') || textLower.includes('wrong product') || textLower.includes('colour wrong') || textLower.includes('color wrong')) {
            return { replyText: '📸 We apologize for the issue. 😔\n\nPlease share your Order ID and a photo of the product. We will verify and resolve this quickly.', sendImages: [] };
        }
        if (textLower.includes('damage') || textLower.includes('defect') || textLower.includes('torn') || textLower.includes('dirty') || textLower.includes('stain') || textLower.includes('hole') || textLower.includes('bad quality') || textLower.includes('quality illa') || textLower.includes('used item') || textLower.includes('packaging')) {
            return { replyText: '😔 We are very sorry. Please share your Order ID along with a photo or video of the product. Our team will verify and arrange a replacement.', sendImages: [] };
        }
        if (textLower.includes('not received') || textLower.includes('kedaikala') || textLower.includes('varala') || textLower.includes('receive pannala') || textLower.includes('delivery delay') || textLower.includes('still not') || textLower.includes('not yet') || textLower.includes('late achu') || textLower.includes('late aguthu') || textLower.includes('parcel varala') || textLower.includes('pakketla')) {
            return { replyText: '😔 We apologize for the delay. Please share your Order ID. We will check the tracking details and provide an update. 📦', sendImages: [] };
        }
        if (textLower.includes('missing') || textLower.includes('item missing') || textLower.includes('parcel missing')) {
            return { replyText: '😔 We apologize. Please share your Order ID along with the unboxing photo. We will verify and resolve this for you.', sendImages: [] };
        }
        return { replyText: '😔 We apologize for the inconvenience. Please share your Order ID, and we will check and assist you immediately. 🙏', sendImages: [] };
    }

    // RETURN / EXCHANGE HANDLER
    if (intent === 'RETURN_EXCHANGE') {
        session.complaintMode = true;
        if (textLower.includes('size match agala') || textLower.includes('size match agulana') || textLower.includes('size wrong') || textLower.includes('size poda')) {
            return { replyText: '📌 Having size issues?\n\nWe offer a 7-day exchange. Please share your Order ID and a photo of the product.', sendImages: [] };
        }
        if (textLower.includes('refund')) {
            return { replyText: '💰 For refunds, please share your Order ID. We will verify and process your refund within 3-5 working days.', sendImages: [] };
        }
        return { replyText: '✅ 7-day return and exchange is available. Please share your Order ID and a photo of the product. 🙏', sendImages: [] };
    }

    // Clear complaint mode if customer shifts to shopping
    if (intent === 'GREETING' || intent === 'PRODUCT_ENQUIRY' || intent === 'ORDER_PLACEMENT' || intent === 'ORDER_CONFIRMATION') {
        session.complaintMode = false;
    }

    // FAQ MATCHES
    if (textLower.includes("delivery eppo") || textLower.includes("delivery time") || textLower.includes("evlo naal") || textLower.includes("evvalavu naal") || textLower.includes("kku evlo naal") || textLower.includes("vanthudum") ||
        textLower.includes("delivery date") || textLower.includes("delivery when") || textLower.includes("when will i get") || textLower.includes("edhana naal") || textLower.includes("7 working days")) {
        return { replyText: "🚚 Delivery usually takes 7 working days across India with FREE Shipping! 😊\n\nFor your specific order status, please share your Order ID.", sendImages: [] };
    }
    // Route any delivery/shipping charge question straight to the support team.
    {
        if (isDeliveryChargeComplaint(textLower)) {
            return { replyText: DELIVERY_CHARGE_SUPPORT_REPLY, sendImages: [] };
        }
        const _stmFeeComplaintSignals = ['problem', 'issue', 'not fair', 'unfair', 'wrong',
            'added', 'getting added', 'per item', 'per product', 'per selection', 'error', 'bug'];
        const _stmHasFeeComplaint = _stmFeeComplaintSignals.some(s => textLower.includes(s));
        if (!_stmHasFeeComplaint && (textLower.includes("delivery charge") || textLower.includes("delivery rate") || textLower.includes("delivery fee") || textLower.includes("shipping charge") || textLower.includes("courier charge"))) {
            return { replyText: DELIVERY_CHARGE_SUPPORT_REPLY, sendImages: [] };
        }
        if (_stmHasFeeComplaint && (textLower.includes("delivery fee") || textLower.includes("shipping fee") || textLower.includes("delivery charge") || textLower.includes("shipping charge"))) {
            return { replyText: `🙏 Sorry for the trouble! This needs our team's attention.\n\nPlease contact us directly and we'll sort it out right away:\n📞 +91 8668066503\n📞 +91 7418755096`, sendImages: [] };
        }
    }
    if (textLower.includes("delivery area") || textLower.includes("deliver panringa") || textLower.includes("tamilnadu") || textLower.includes("india delivery") || textLower.includes("all india")) {
        return { replyText: "✅ We deliver all across India! 🚚", sendImages: [] };
    }
    if (textLower.includes("tracking") || textLower.includes("where is my order") || textLower.includes("order enga") || textLower.includes("track order") || textLower.includes("order status")) {
        return { replyText: "Please share your Order ID. We will check the tracking details and update you. 📦", sendImages: [] };
    }
    if (textLower.includes("size match agala") || textLower.includes("size match agulana") || textLower.includes("size chart") || textLower.includes("shirt small") || textLower.includes("shirt big") || textLower.includes("wrong size") || textLower.includes("size poda") || textLower.includes("size guide")) {
        return { replyText: "📌 Size Guide:\n\nS - 38\" chest\nM - 40\" chest\nL - 42\" chest\nXL - 44\" chest\n\nIf you have any questions or need to arrange an exchange, please provide your Order ID! 😊", sendImages: [] };
    }
    if (textLower.includes("return") || textLower.includes("exchange") || textLower.includes("refund") || textLower.includes("replace") || textLower.includes("maatunga")) {
        return { replyText: "✅ 7-day return and exchange is available. Please share your Order ID and a photo of the product.", sendImages: [] };
    }
    if (textLower.includes("damage") || textLower.includes("torn") || textLower.includes("wrong colour") || textLower.includes("vera colour") || textLower.includes("wrong color") || textLower.includes("wrong product") || textLower.includes("defect")) {
        return { replyText: "📸 Please send your Order ID and a photo of the product. We will verify and arrange an exchange for you. 😊", sendImages: [] };
    }
    if (textLower.includes("payment failed") || textLower.includes("payment fail") || textLower.includes("transaction failed") || textLower.includes("money deducted") || textLower.includes("amount deducted") || textLower.includes("payment issue") || textLower.includes("payment problem") || textLower.includes("payment error")) {
        return { replyText: CUSTOMER_SUPPORT_MESSAGE, sendImages: [] };
    }
    if (textLower.includes("cod iruka") || textLower.includes("cash on delivery") || textLower.includes("cod available") || textLower.includes("cod facility") || textLower.includes("cash payment") || textLower.includes("cash la pay") || textLower === "cod") {
        return { replyText: COD_NOT_AVAILABLE_REPLY, sendImages: [] };
    }
    if (textLower === "gpay" || textLower.includes("google pay") || textLower.includes("online payment") || textLower.includes("how to pay") || textLower.includes("payment method") || textLower.includes("upi")) {
        return { replyText: ONLINE_PAYMENT_INFO_REPLY, sendImages: [] };
    }
    if (textLower.includes("gpay pannalama") || textLower.includes("upi address") || textLower.includes("payment details") || textLower.includes("pay panna") || textLower.includes("payment eppo") || textLower.includes("gpay number")) {
        return {
            replyText: "💳 Payment Details:\n\nGPay / UPI: yourupi@okaxis\n\nPlease share a screenshot once the payment is completed. 😊",
            sendImages: []
        };
    }
    if (textLower.includes("online pay") || textLower.includes("prepaid") || textLower.includes("netbanking") || textLower.includes("card")) {
        return { replyText: "💳 GPay, PhonePe, and UPI payments are accepted.\n\nUPI ID: yourupi@okaxis", sendImages: [] };
    }
    if (textLower.includes("discount") || textLower.includes("offer") || textLower.includes("sale") || textLower.includes("coupon") || textLower.includes("rate kam") || textLower.includes("cheap") || textLower.includes("kammiya")) {
        return { replyText: "We offer fixed pricing as our products are already at the best possible price. Thank you for understanding! 😊🔥", sendImages: [] };
    }
    if (textLower.includes("bulk") || textLower.includes("wholesale") || textLower.includes("minimum order") || textLower.includes("lots")) {
        return { replyText: "For bulk orders, please contact us directly. Our team will get in touch with you. 📞", sendImages: [] };
    }
    if (textLower.includes("vere color") || textLower.includes("vera colour") || textLower.includes("other color") || textLower.includes("different color") || textLower.includes("color available") || textLower.includes("colour iruka")) {
        return { replyText: "Please select a category, and we will share the list of available colors! 😊", sendImages: [] };
    }
    // GENERIC COLOR INQUIRY — broader catch-all for color questions the more specific phrasings
    // above didn't already match (e.g. "colours", "colors available?"). Checked after those so
    // existing FAQ wording keeps its current reply unchanged.
    if (["colour", "colours", "color", "colors"].some(w => textLower.includes(w)) ||
        COLOR_KEYWORDS.some(c => textLower.includes(c))) {
        return { replyText: GENERIC_COLOR_INQUIRY_REPLY, sendImages: [] };
    }
    if (textLower.includes("quality") || textLower.includes("fabric") || textLower.includes("material") || textLower.includes("genuine") || textLower.includes("original")) {
        return { replyText: "💪 100% premium quality products. Super Collections guarantees premium quality! 😊", sendImages: [] };
    }
    if (textLower.includes("shop address") || textLower.includes("store address") || textLower.includes("shop enga") || textLower.includes("location") || textLower.includes("contact number") || textLower.includes("phone number kodu")) {
        return { replyText: "🏪 Super Collections\n\nWe accept online orders only. Please place your order via WhatsApp! 😊", sendImages: [] };
    }

    // NOT INTERESTED
    const notInterestedKeywords = ["no bro", "ethum venam", "vendam", "later", "paravala"];
    if (notInterestedKeywords.some(kw => textLower.includes(kw))) {
        session.cart = [];
        session.subCategories = null;
        session.selectedParentCategory = null;
        session.state = "AWAITING_TOP_CATEGORY_SELECTION";
        session.pendingProduct = null;
        session.selectedSize = null;
        session.crossSellShown = (!session.cart || session.cart.length === 0) ? false : session.crossSellShown;
        session.cartCrossSellShown = false;
        return {
            replyText: "Feel free to message us anytime for your future shopping needs. Thank you for choosing Super Collections! 😊",
            sendImages: []
        };
    }

    // GREETING ("hi", "hello", etc.)
    if (isGreeting) {
        session.cart = [];
        session.orderingQueue = [];
        session.pendingSelections = {};
        session.pendingOrder = [];
        session.pendingProduct = null;
        session.selectedSize = null;
        session.crossSellShown = false;
        session.cartCrossSellShown = false;
        session.awaitingOrderHelpChoice = false;

        console.log('[IntroMenu] Greeting detected — showing main menu for', from);
        session.state = "AWAITING_MAIN_MENU_SELECTION";
        return {
            replyText: MAIN_MENU_TEXT,
            sendImages: []
        };
    }

    // CHECKOUT INITIATION
    if (isCheckoutTrigger) {
        return await startCheckout(session, from, products);
    }

    // NATURAL CATEGORY / PRODUCT SEARCH
    if (isCategorySearch) {
        let matched = products.filter(p => Number(p.stock) > 0);

        // Parse price threshold
        let maxPrice = null;
        const underMatch = textLower.match(/(?:under|below|less than)\s*₹?\s*(\d+)/);
        if (underMatch) {
            maxPrice = parseInt(underMatch[1], 10);
        }

        // Clean query text
        let queryClean = textLower.replace(/(?:under|below|less than)\s*₹?\s*\d+/, '').trim();
        const keywords = queryClean.split(/\s+/).filter(word => word.length > 0 && word !== "bro" && word !== "anna");

        // Filter active products
        matched = matched.filter(p => {
            if (maxPrice && p.price) {
                const parsedPrice = parseFloat(p.price.replace(/[^\d.]/g, ''));
                if (isNaN(parsedPrice) || parsedPrice > maxPrice) return false;
            }
            if (keywords.length > 0) {
                return keywords.every(kw => {
                    return (
                        p.name?.toLowerCase().includes(kw) ||
                        p.category?.toLowerCase().includes(kw) ||
                        (p.color && p.color.toLowerCase().includes(kw)) ||
                        (p.pattern && p.pattern.toLowerCase().includes(kw))
                    );
                });
            }
            return true;
        });

        if (matched.length > 0) {
            let replyText = `🔍 *Search Results:* (Stock available)\n\n`;

            const displayProducts = matched.slice(0, 10);
            displayProducts.forEach((p, idx) => {
                let displayName = p.name;
                if (p.color && !displayName.toLowerCase().includes(p.color.toLowerCase())) {
                    displayName = `${p.color} ${displayName}`;
                }
                replyText += `*${idx + 1}.* ${displayName}\n`;
                replyText += `   💰 ₹${p.price}  |  📦 Stock: ${p.stock}\n\n`;
            });
            replyText += `Please reply with the product number.`;

            session.searchProducts = displayProducts;
            session.state = "AWAITING_MODEL_SELECTION";

            return { replyText, sendImages: [], searchProducts: displayProducts, listContext: { type: 'products', data: displayProducts } };
        } else {
            return buildGuidedFallbackReply(session);
        }
    }

    // SMART FALLBACKS & GENERAL FALLBACKS
    if (session.state === "AWAITING_POST_ADD_TO_CART_DECISION") {
        return {
            replyText: `⚠️ Invalid option. Please choose one of the options below:`,
            sendButtons: {
                body: `What would you like to do next?`,
                buttons: [
                    { id: 'choose_same_cat', title: '🔄 Same Category' },
                    { id: 'continue_diff_cat', title: '🛍️ Other Category' },
                    { id: 'cart_summary', title: '🛒 Checkout' }
                ]
            },
            sendImages: []
        };
    }
    if (session.state === "AWAITING_CART_SUMMARY_DECISION") {
        const _promoLbl = `🛍️ Shop ${session.crossSellPromoCategory || 'Pants'}`;
        return {
            replyText: `⚠️ Invalid option. Please choose:`,
            sendButtons: {
                body: `Select option:`,
                buttons: [
                    { id: 'view_matches', title: _promoLbl },
                    { id: 'continue_checkout', title: '🛒 Checkout' },
                    { id: 'cancel_order', title: '❌ Cancel' }
                ]
            },
            sendImages: []
        };
    }
    if (session.state === "AWAITING_ORDER_CONFIRMATION") {
        return {
            replyText: `⚠️ Invalid response. Please choose an option:\n1. Confirm\n2. Modify\n3. Cancel`,
            sendImages: []
        };
    }
    if (session.state === "AWAITING_CHECKOUT_USE_SAVED_ADDRESS") {
        return {
            replyText: "⚠️ Please reply with YES or NO to use your saved address.",
            sendImages: []
        };
    }
    if (session.state === "AWAITING_CHECKOUT_NAME") {
        return {
            sendButtons: {
                body: "👤 Please enter your *Full Name*:",
                buttons: [
                    { id: 'cancel_shopping', title: '❌ Cancel' }
                ]
            },
            sendImages: []
        };
    }
    if (session.state === "AWAITING_CHECKOUT_PHONE") {
        return {
            replyText: "⚠️ Please enter a valid mobile number or choose to use your current WhatsApp number.",
            sendImages: []
        };
    }
    if (session.state === "AWAITING_CHECKOUT_PINCODE") {
        return {
            sendButtons: {
                body: "⚠️ Please enter your 6-digit *Delivery Pincode*:",
                buttons: [
                    { id: 'cancel_shopping', title: '❌ Cancel' }
                ]
            },
            sendImages: []
        };
    }
    if (session.state === "AWAITING_CHECKOUT_ADDRESS") {
        return {
            sendButtons: {
                body: "🏠 Please enter your *Delivery Address* (Door No, Street Name, Area/City):",
                buttons: [
                    { id: 'cancel_shopping', title: '❌ Cancel' }
                ]
            },
            sendImages: []
        };
    }
    if (session.state === "AWAITING_TOP_CATEGORY_SELECTION") {
        // Reached only when the message isn't purely numbers+separators — a numbers-only reply
        // (single or multiple, e.g. "1,2 & 3") is always handled earlier, by the
        // AWAITING_TOP_CATEGORY_SELECTION handler above. This covers mixed text that merely
        // contains a digit (e.g. "category 5 please").
        if (!/\d/.test(textLower)) {
            return buildGuidedFallbackReply(session);
        }
        return {
            replyText: hasMultipleNumbers(textLower) ? MULTIPLE_NUMBERS_REPLY : `⚠️ Invalid format. Please reply with a category number from 1 to ${TOP_CATEGORY_MENU_NAMES.length}. 😊`,
            sendImages: []
        };
    }
    if (session.state === "AWAITING_MODEL_SELECTION") {
        // Only nudge "reply with a number" when (a) a real product list is actually active, AND
        // (b) the message contains a digit at all — i.e. it at least looks like an attempted
        // selection. Free text with no digits (typo'd FAQ, random question, etc.) was never a
        // selection attempt, so it gets the friendly generic reply regardless of list state —
        // a stale/idle session has no list, and even a real list shouldn't force non-numeric
        // text through list-validation wording.
        if (!(session.searchProducts?.length > 0) || !/\d/.test(textLower)) {
            return buildGuidedFallbackReply(session);
        }
        return {
            replyText: hasMultipleNumbers(textLower) ? MULTIPLE_NUMBERS_REPLY : `⚠️ Invalid format. Please reply with a number from the list (1, 2, 3...). 😊`,
            sendImages: []
        };
    }
    if (session.state === "AWAITING_SUBCATEGORY_SELECTION") {
        // Same idea — AWAITING_SUBCATEGORY_SELECTION doubles as the default/idle state, so an
        // empty subCategories list means no menu is actually active right now. And digit-free text
        // was never a list-selection attempt, so it shouldn't get list-validation wording either.
        if (!(session.subCategories?.length > 0) || !/\d/.test(textLower)) {
            return buildGuidedFallbackReply(session);
        }
        return {
            replyText: hasMultipleNumbers(textLower) ? MULTIPLE_NUMBERS_REPLY : `⚠️ Invalid format. Please reply with a number from the list (1, 2, 3...). 😊`,
            sendImages: []
        };
    }
    if (session.state === "AWAITING_SIZE_SELECTION") {
        const sizeList = session.pendingProduct?.sizes
            ? (Array.isArray(session.pendingProduct.sizes) ? session.pendingProduct.sizes.join(', ') : session.pendingProduct.sizes)
            : 'S, M, L, XL';
        return {
            replyText: `Please select a size. 😊 Available sizes: ${sizeList}`,
            sendImages: []
        };
    }
    if (session.state === "AWAITING_CART_CONFIRM") {
        return {
            replyText: `⚠️ Invalid response. Please reply with YES or NO. 😊`,
            sendImages: []
        };
    }
    if (session.state === "AWAITING_MORE_ITEMS") {
        return {
            replyText: `⚠️ Invalid response. Please reply with YES or NO. 😊`,
            sendImages: []
        };
    }
    // Dynamic general fallback — short pointer to the menu/website instead of dumping the entire
    // numbered category+subcategory list in chat (see Bug 3).
    return buildGuidedFallbackReply(session);
}

export async function handleSalesAssistantJS(from, userMessage, products, session) {
    const res = await _handleSalesAssistantJS(from, userMessage, products, session);
    if (res && typeof res === 'object') {
        if (res.crossSellShown === undefined) {
            res.crossSellShown = session.crossSellShown;
        }
        if (res.cartCrossSellShown === undefined) {
            res.cartCrossSellShown = session.cartCrossSellShown;
        }
        if (res.sendButtons && res.sendButtons.buttons) {
            const buttons = res.sendButtons.buttons;
            const hasCancel = buttons.some(b =>
                b.id === 'cancel_shopping' ||
                b.id.toLowerCase().includes('cancel') ||
                b.title.toLowerCase().includes('cancel') ||
                ['cancel_continue_shopping', 'cancel_exit_shopping', 'cancel_clear_exit', 'cancel_checkout'].includes(b.id)
            );
            if (!hasCancel) {
                buttons.push({ id: 'cancel_shopping', title: '❌ Cancel' });
            }
        }
    }
    return res;
}

// =============================
// Core Message Handler (async — uses await for all DB calls)
// =============================

// =============================
// DEMO MODE — fully isolated from Super Collections logic.
// Reads/writes ONLY demo_shops / demo_products. Never touches products,
// orders, WooCommerce, Razorpay, or the real sales assistant. Any error in
// here is caught locally and can't crash or fall through into the real bot.
// =============================
async function handleDemoFlow(message, session, from) {
    try {
        const { data: demoShop, error: shopError } = await supabase
            .from('demo_shops')
            .select('*')
            .eq('id', session.active_demo_id)
            .maybeSingle();

        if (shopError) throw shopError;

        // Shop was deleted from the dashboard mid-demo — bail out of demo mode cleanly.
        if (!demoShop) {
            session.active_demo_id = null;
            await saveSession(from, session);
            const msg = "Demo shop kedaikala 🙁. Demo mode-a off panniten. 'demo <CODE>' nu type pannunga try pannunga.";
            await sendText(from, msg);
            await logChatMessage(from, 'bot', msg, 'text');
            return;
        }

        const { data: demoProducts, error: productsError } = await supabase
            .from('demo_products')
            .select('*')
            .eq('demo_shop_id', demoShop.id)
            .order('created_at', { ascending: false });

        if (productsError) throw productsError;

        const products = demoProducts || [];
        const text = (message || '').toLowerCase().trim();

        const formatMenuText = () => {
            if (products.length === 0) {
                return `🏪 *${demoShop.shop_name}* (DEMO MODE)\n\nInnum products add pannala. Dashboard Demo Manager-la products add pannunga!`;
            }
            let out = `🏪 *${demoShop.shop_name}* (DEMO MODE)\n\nEngal products:\n\n`;
            products.forEach((p, i) => {
                out += `${i + 1}. ${p.name} — ₹${Number(p.price).toLocaleString('en-IN')}\n`;
            });
            out += `\nProduct peru type pannunga, illa "order" nu sollunga sample order eppadi irukum nu paakka.\n'exit demo' nu type panna real store-ku thirumba varalam.`;
            return out;
        };

        // 1. Greeting / menu request
        if (/^(hi|hello|hey|menu|vanakkam|start|products?|hai)$/i.test(text)) {
            const menuMsg = formatMenuText();
            await sendText(from, menuMsg);
            await logChatMessage(from, 'bot', menuMsg, 'text');
            return;
        }

        // 2. Order intent — FAKE confirmation only. No row is written anywhere,
        //    no WooCommerce/Razorpay call is made, no message goes to anyone else.
        if (/\b(order|book|buy|confirm)\b/i.test(text)) {
            const confirmMsg = `✅ *Order received ✅ ${demoShop.shop_name}*\n\n_(DEMO ONLY — no real order was placed, nothing was charged, no one else was notified.)_`;
            await sendText(from, confirmMsg);
            await logChatMessage(from, 'bot', confirmMsg, 'text');
            return;
        }

        // 3. Product / category name query
        const matches = products.filter(p =>
            (p.name && p.name.toLowerCase().includes(text)) ||
            (p.category && p.category.toLowerCase().includes(text))
        );

        if (matches.length > 0) {
            for (const p of matches.slice(0, 5)) {
                const sizesLine = Array.isArray(p.sizes) && p.sizes.length ? `\nSizes: ${p.sizes.join(', ')}` : '';
                const caption = `*${p.name}*\n₹${Number(p.price).toLocaleString('en-IN')}${p.category ? `\nCategory: ${p.category}` : ''}${sizesLine}`;
                if (p.image_url) {
                    await sendImage(from, p.image_url, caption);
                } else {
                    await sendText(from, caption);
                }
                await logChatMessage(from, 'bot', caption, p.image_url ? 'image' : 'text', p.image_url || null);
            }
            const followUp = `Order panna "order" nu type pannunga, illa vera product peru sollunga.`;
            await sendText(from, followUp);
            await logChatMessage(from, 'bot', followUp, 'text');
            return;
        }

        // 4. Fallback — show the menu again
        const fallbackMsg = formatMenuText();
        await sendText(from, fallbackMsg);
        await logChatMessage(from, 'bot', fallbackMsg, 'text');
    } catch (err) {
        console.error('❌ [handleDemoFlow] Error:', err.message);
        await sendText(from, "⚠️ Demo mode-la konjam error. Try pannunga malli.");
    }
}

async function handleMessage(msg) {
    const text = msg.text?.body?.trim() || msg.interactive?.button_reply?.id?.trim() || msg.interactive?.list_reply?.id?.trim() || '';
    const from = msg.from;

    console.log(`[handleMessage] from=${from} | text="${text}"`);

    if (!text) {
        console.log('[handleMessage] ⚠️ Empty text — ignoring.');
        return;
    }

    const logText = msg.text?.body?.trim() || msg.interactive?.button_reply?.title?.trim() || msg.interactive?.button_reply?.id?.trim() || msg.interactive?.list_reply?.title?.trim() || msg.interactive?.list_reply?.id?.trim() || '';
    await logChatMessage(from, 'customer', logText, 'text', null, msg.id);

    // Check if bot is paused
    const chats = await getChats();
    if (chats[from]?.botPaused) {
        console.log(`[handleMessage] Bot is PAUSED for ${from}. Skipping auto-reply.`);
        return;
    }

    console.log(`[handleMessage] Bot active for ${from} — processing...`);

    // Serialize processing per customer: if a previous message from the same
    // customer is still being handled (e.g. two messages sent seconds apart),
    // wait for it to finish so this request reads post-write session state
    // instead of evaluating its menu selection against a stale one.
    const sessionLockAcquired = await waitForSessionLock(from);

    try {
        const products = await getProducts();
        const orders = await getOrders();
        console.log(`[handleMessage] Loaded ${products.length} products, ${orders.length} orders from Supabase.`);

            // ===============================
            // QUICK KEYWORD: OFFER JEAN
            // If user asks for offer jean(s), return only products in the Offer Jeans Pant
            // category. A broad "pants" match returned unrelated items such as Polo Fit pants.
            // ===============================
            const textLower = (text || '').toLowerCase();
            if (textLower.includes('offer jean') || textLower.includes('offer jeans') || /\boffer\s+jean/i.test(text)) {
                try {
                    const getName = p => p.name || p.Name || p.product_name || '';

                    const offerJeans = (products || []).filter(p => {
                        const name = (getName(p) || '').toLowerCase();
                        const categories = [p.category, p.Type, ...(Array.isArray(p.categories) ? p.categories : [])]
                            .filter(Boolean)
                            .join(' ')
                            .toLowerCase();
                        return /offer\s*jeans?/.test(`${name} ${categories}`);
                    });

                    if (!offerJeans || offerJeans.length === 0) {
                        const fallback = 'Here are our offer jeans: https://www.supercollections.in/product-category/pants/offer-jeans-pant/';
                        await sendText(from, fallback);
                        await logChatMessage(from, 'bot', fallback, 'text');
                        return;
                    }

                    // A WhatsApp chat stacks ordinary image messages vertically. Generate one
                    // collage instead, so the offer-jean photos are displayed as a clean grid.
                    const optionsToShow = [...offerJeans]
                        .sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
                    const categoryUrl = addWhatsAppUTM('https://www.supercollections.in/product-category/pants/offer-jeans-pant/');
                    const collageUrl = await createProductCollage(optionsToShow, 1, products, true);

                    if (collageUrl) {
                        const caption = 'Offer Jeans Pant\nStarting at ₹329';
                        await sendImage(from, collageUrl, caption);
                        await logChatMessage(from, 'bot', caption, 'image', null, null);

                        const bodyText = 'Our latest Offer Jeans collection is above. Tap below to view colours, select size and order.';
                        await sendCtaUrlMessage(from, bodyText, 'View Offer Jeans', categoryUrl);
                        await logChatMessage(from, 'bot', `${bodyText}\n${categoryUrl}`, 'text');
                    } else {
                        // Keep a useful route to the exact category if a temporary image or
                        // storage problem prevents the grid from being generated.
                        const fallback = `Here are our Offer Jeans: ${categoryUrl}`;
                        await sendText(from, fallback);
                        await logChatMessage(from, 'bot', fallback, 'text');
                    }

                    return;
                } catch (ie) {
                    console.error('[offer-jean] Error handling offer jean:', ie.message);
                }
            }

        // Admin Commands
        if (text.toUpperCase().startsWith('ADMIN')) {
            const parts = text.toUpperCase().split(' ');
            const cmd = parts[1];

            if (cmd === 'ORDERS') {
                const activeOrders = orders.filter(o => o.status !== 'cancelled').slice(-10);
                if (activeOrders.length === 0) {
                    return await sendText(from, "No active orders found.");
                }
                let reply = `📋 *Recent Orders:*\n\n`;
                activeOrders.forEach(o => {
                    reply += `🆔 ${o.id || o.orderId}\n👤 ${o.customer || o.customerName || o.customerDetails}\n🛍️ ${o.items ? o.items.map(item => item.product).join(', ') : (o.product || o.shirtName)} (x${o.quantity || 1})\n📦 Status: ${o.status}\n\n`;
                });
                return await sendText(from, reply);
            }

            if (cmd === 'CANCEL' && parts[2]) {
                const id = parts[2];
                const order = orders.find(o => o.id === id || o.orderId === id);
                if (order && order.status !== 'cancelled') {
                    const { error } = await supabase.from('orders').update({ status: 'cancelled' }).eq('id', id);
                    if (error) console.error('❌ Error cancelling order:', error.message);

                    // Restore stock for each item
                    if (order.items && order.items.length > 0) {
                        for (const item of order.items) {
                            const product = products.find(p => String(p.id) === String(item.productId) || p.code === item.productId);
                            if (product) {
                                await supabase.from('products').update({ stock: String(Number(product.stock) + 1) }).eq('id', product.id);
                            }
                        }
                    }
                    return await sendText(from, `🚫 Order ${id} cancelled. Stock restored.`);
                }
                return await sendText(from, `❌ Order ${id} not found or already cancelled.`);
            }
            return;
        }

        const session = await getSession(from);

        // =============================
        // DEMO MODE — early, self-contained check. Handles "demo <CODE>" /
        // "exit demo" / "demo off", and routes any message while
        // session.active_demo_id is set entirely to handleDemoFlow(),
        // returning before any Super Collections logic below can run.
        // =============================
        const demoStartMatch = text.match(/^demo\s+(\w+)/i);
        const isDemoExitCommand = /^(exit demo|demo off)$/i.test(text.trim());

        if (demoStartMatch) {
            const code = demoStartMatch[1].toUpperCase();
            const { data: demoShop, error: demoShopError } = await supabase
                .from('demo_shops')
                .select('*')
                .eq('demo_code', code)
                .maybeSingle();

            if (demoShopError) {
                console.error('❌ Error looking up demo shop:', demoShopError.message);
            }

            if (demoShop) {
                session.active_demo_id = demoShop.id;
                await saveSession(from, session);
                const welcomeMsg = demoShop.welcome_message
                    || `Vanakkam! 🙏 *${demoShop.shop_name}*-ku welcome pannuren.\nEppadi help pannalam? Products paakanuma?`;
                await sendText(from, welcomeMsg);
                await logChatMessage(from, 'bot', welcomeMsg, 'text');
            } else {
                const notFoundMsg = "Demo code thappu, sari-a type pannunga";
                await sendText(from, notFoundMsg);
                await logChatMessage(from, 'bot', notFoundMsg, 'text');
            }
            return;
        }

        if (isDemoExitCommand) {
            if (session.active_demo_id) {
                session.active_demo_id = null;
                await saveSession(from, session);
                const exitMsg = "Demo mode off pannitten. Normal store-ku thirumbi vandhutom! 🛍️";
                await sendText(from, exitMsg);
                await logChatMessage(from, 'bot', exitMsg, 'text');
            } else {
                const notInDemoMsg = "Demo mode already off dhaan irukku.";
                await sendText(from, notInDemoMsg);
                await logChatMessage(from, 'bot', notInDemoMsg, 'text');
            }
            return;
        }

        if (session.active_demo_id) {
            await handleDemoFlow(text, session, from);
            return;
        }

        // Recover state context if replying to a listed menu message
        const quotedMsgId = msg.context?.id;
        const isListReply = Boolean(msg.interactive?.list_reply?.id);
        if (isListReply && quotedMsgId && session.msgContext?.[quotedMsgId]) {
            const context = session.msgContext[quotedMsgId];
            console.log(`[handleMessage] Recovered context from quoted message ${quotedMsgId}:`, context);
            if (context.type === 'subcategories') {
                session.state = "AWAITING_SUBCATEGORY_SELECTION";
                session.subCategories = context.data;
                session.selectedParentCategory = context.selectedParentCategory;
            } else if (context.type === 'products') {
                session.state = "AWAITING_MODEL_SELECTION";
                session.searchProducts = context.data;
                session.selectedSubCategory = context.selectedSubCategory;
                session.selectedParentCategory = context.selectedParentCategory;
            } else if (context.type === 'recommendation_choice') {
                session.state = "AWAITING_RECOMMENDATION_CHOICE";
                session.pendingProduct = context.pendingProduct;
                session.originalProductId = context.originalProductId;
                session.recommendedIds = context.recommendedIds;
                session.isRecommendation = true;
            }
        }

        const aiResponse = await handleSalesAssistantJS(from, text, products, session);

        // Handle human handoff if requested
        if (aiResponse.isHumanHandoff) {
            const { error: pauseError } = await supabase
                .from('chats')
                .update({ bot_paused: true })
                .eq('customer_phone', from);
            if (pauseError) {
                console.log(`❌ Error pausing bot for human handoff: ${pauseError.message}`);
            }
        }

        // Execute session side effects
        if (aiResponse.cart) session.cart = aiResponse.cart;
        if (aiResponse.selectedColor !== undefined) session.selectedColor = aiResponse.selectedColor;
        if (aiResponse.selectedSize !== undefined) session.selectedSize = aiResponse.selectedSize;
        if (aiResponse.searchProducts !== undefined) session.searchProducts = aiResponse.searchProducts;
        if (aiResponse.lastRecommendation !== undefined) session.lastRecommendation = aiResponse.lastRecommendation;
        if (aiResponse.awaitingRecommendationResponse !== undefined) session.awaitingRecommendationResponse = aiResponse.awaitingRecommendationResponse;
        if (aiResponse.awaitingCartAdditionConfirmation !== undefined) session.awaitingCartAdditionConfirmation = aiResponse.awaitingCartAdditionConfirmation;
        if (aiResponse.pendingProduct !== undefined) session.pendingProduct = aiResponse.pendingProduct;
        if (aiResponse.crossSellShown !== undefined) session.crossSellShown = aiResponse.crossSellShown;
        if (aiResponse.cartCrossSellShown !== undefined) session.cartCrossSellShown = aiResponse.cartCrossSellShown;

        // Save session details to Supabase
        if (aiResponse && aiResponse.shouldDeleteSession) {
            await deleteSession(from);
        } else {
            await saveSession(from, session);
        }

        // Order Confirmed — save to Supabase + update stock
        if (aiResponse.isOrderConfirmed && aiResponse.orderDetails) {
            const orderId = 'ORD-' + Date.now();
            const orderDate = new Date();
            const dateStr = orderDate.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Asia/Kolkata' });
            const timeStr = orderDate.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });

            const cartItems = session.cart;
            const totalPrice = cartItems.reduce((sum, item) => sum + Number(item.price) * (item.qty || 1), 0);

            const newOrder = {
                id: orderId,
                customer_phone: from,
                customer_name: aiResponse.orderDetails.customerName || '',
                customer_address: aiResponse.orderDetails.customerAddress || '',
                items: cartItems.map(item => ({
                    productId: item.id || item.productId,
                    product: item.product || item.name,
                    color: item.color || '',
                    size: item.size || 'N/A',
                    price: Number(item.price),
                    qty: item.qty || 1
                })),
                total_price: totalPrice,
                status: 'pending_payment',
                date: orderDate.toISOString()
            };

            const { error: insertError } = await supabase.from('orders').insert([newOrder]);
            if (insertError) console.error('❌ Error inserting order:', insertError.message);

            // Decrement stock
            for (const item of cartItems) {
                const product = products.find(p => String(p.id) === String(item.id || item.productId) || p.code === item.code);
                if (product) {
                    const newStock = Math.max(0, Number(product.stock) - (item.qty || 1));
                    await supabase.from('products').update({ stock: String(newStock) }).eq('id', product.id);
                }
            }

            // Build & send bill
            const divider = '──────────────────────';
            let bill = `${divider}\n`;
            bill += `🏪 *SUPER COLLECTIONS*\n`;
            bill += `${divider}\n`;
            bill += `🧾 *INVOICE / BILL*\n\n`;
            bill += `📋 *Order ID:* ${orderId}\n`;
            bill += `📅 *Date:* ${dateStr}  ${timeStr}\n`;
            bill += `${divider}\n`;
            bill += `👤 *Customer Details:*\n`;
            bill += `Name    : ${aiResponse.orderDetails.customerName}\n`;
            bill += `Phone   : ${aiResponse.orderDetails.customerPhone || from}\n`;
            bill += `Address : ${aiResponse.orderDetails.customerAddress}\n`;
            bill += `${divider}\n`;
            bill += `🛒 *Items Ordered:*\n\n`;
            cartItems.forEach((item, i) => {
                const colorPrefix = item.color ? `${item.color} ` : '';
                bill += `${i + 1}. ${colorPrefix}${item.product || item.name}\n`;
                bill += `   Size: ${item.size}  |  Qty: ${item.qty || 1}  |  ₹${Number(item.price) * (item.qty || 1)}\n`;
            });
            bill += `${divider}\n`;
            bill += `💰 *Total: ₹${totalPrice}*\n`;
            bill += `${divider}\n`;

            // Try to create Razorpay Payment Link
            let paymentLink = null;
            if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
                paymentLink = await createRazorpayPaymentLink(
                    orderId,
                    totalPrice,
                    aiResponse.orderDetails.customerName,
                    aiResponse.orderDetails.customerPhone || from
                );
            }

            if (paymentLink) {
                bill += `💳 *Payment:* Online Payment (Razorpay)\n`;
                bill += `🔗 *Pay Link:* ${paymentLink}\n\n`;
                bill += `⏳ Please click the link above to pay via UPI, GPay, PhonePe, Card, or NetBanking.\n`;
                bill += `Once paid, your order will be confirmed automatically! 😊\n`;
            } else {
                // Fallback to manual UPI
                bill += `💳 *Payment:* GPay / UPI\n`;
                bill += `📲 yourupi@okaxis\n\n`;
                bill += `📨 Please share a screenshot of the payment receipt.\n`;
                bill += `Our representative will contact you shortly! 😊\n`;
            }

            bill += `${divider}\n`;
            bill += `🙏 Thanks for shopping at\n`;
            bill += `*Super Collections!* ❤️`;

            // Order placed — wipe the session row entirely (cart, subcategory/numeric-list
            // context, checkout fields, everything) so the customer's next message starts from a
            // clean, neutral state instead of being validated against stale leftover context.
            await deleteSession(from);
            await sendText(from, bill);
            await logChatMessage(from, 'bot', bill);
            return;
        }

        // Send messages to user
        if (Array.isArray(aiResponse.sendImages)) {
            for (const img of aiResponse.sendImages) {
                if (img.url && img.url.startsWith('http')) {
                    await sendImage(from, img.url, img.caption || '');
                    await logChatMessage(from, 'bot', img.caption || '', 'image', img.url);
                }
            }
        }
        let sentMsgId = null;
        if (aiResponse.replyText) {
            const apiRes = await sendText(from, aiResponse.replyText);
            sentMsgId = apiRes?.messages?.[0]?.id;
            await logChatMessage(from, 'bot', aiResponse.replyText, 'text', null, sentMsgId);
        }
        if (aiResponse.sendList) {
            const listData = aiResponse.sendList;
            const apiRes = await sendList(
                from,
                listData.body,
                listData.buttonText,
                listData.sections,
                listData.headerText,
                listData.footerText
            );
            const listMsgId = apiRes?.messages?.[0]?.id;
            if (listMsgId) {
                sentMsgId = listMsgId;
            }
            const listLog = `${listData.body}\n[${listData.buttonText}]`;
            await logChatMessage(from, 'bot', listLog, 'text', null, listMsgId);
        }
        if (aiResponse.sendCtaUrl) {
            const ctaData = aiResponse.sendCtaUrl;
            try {
                const apiRes = await sendCtaUrlMessage(from, ctaData.body, ctaData.buttonText, ctaData.url);
                const ctaMsgId = apiRes?.messages?.[0]?.id;
                if (ctaMsgId) {
                    sentMsgId = ctaMsgId;
                }
                await logChatMessage(from, 'bot', `${ctaData.body}\n[${ctaData.buttonText}]`, 'text', null, ctaMsgId);
            } catch (err) {
                console.error('[sendCtaUrl] Failed to send CTA URL message:', JSON.stringify(err.response?.data || err.message, null, 2));
            }
        }
        if (Array.isArray(aiResponse.sendProductCards)) {
            for (const card of aiResponse.sendProductCards) {
                try {
                    const apiRes = await sendProductCtaCard(from, card.imageUrl, card.body, card.buttonText, card.url);
                    const cardMsgId = apiRes?.messages?.[0]?.id;
                    if (cardMsgId) {
                        sentMsgId = cardMsgId;
                    }
                    await logChatMessage(from, 'bot', `${card.body}\n[${card.buttonText}]`, 'text', null, cardMsgId);
                } catch (err) {
                    console.error('[sendProductCards] Failed to send product card:', JSON.stringify(err.response?.data || err.message, null, 2));
                    try {
                        if (card.imageUrl && card.imageUrl.startsWith('http')) {
                            await sendImage(from, card.imageUrl, '');
                            await logChatMessage(from, 'bot', '', 'image', card.imageUrl);
                        }
                        const ctaRes = await sendCtaUrlMessage(from, card.body, card.buttonText || 'Shop Now', card.url);
                        const fallbackMsgId = ctaRes?.messages?.[0]?.id;
                        if (fallbackMsgId) sentMsgId = fallbackMsgId;
                        await logChatMessage(from, 'bot', `${card.body}\n[${card.buttonText || 'Shop Now'}]`, 'text', null, fallbackMsgId);
                    } catch (fbErr) {
                        console.error('[sendProductCards] Fallback failed:', JSON.stringify(fbErr.response?.data || fbErr.message, null, 2));
                    }
                }
            }
        }

        // Store the context for this message
        if (sentMsgId && aiResponse.listContext && (!aiResponse || !aiResponse.shouldDeleteSession)) {
            session.msgContext = session.msgContext || {};
            session.msgContext[sentMsgId] = aiResponse.listContext;

            // Limit mapping size
            const keys = Object.keys(session.msgContext);
            if (keys.length > 20) {
                delete session.msgContext[keys[0]];
            }
            await saveSession(from, session);
        }
        if (aiResponse.sendButtons) {
            await sendButtons(
                from,
                aiResponse.sendButtons.body,
                aiResponse.sendButtons.buttons,
                { addCancel: aiResponse.sendButtons.addCancel !== false }
            );
            let buttonMsg = aiResponse.sendButtons.body;
            if (aiResponse.sendButtons.buttons) {
                buttonMsg += '\n' + aiResponse.sendButtons.buttons.map(b => `[${b.title}]`).join(' ');
            }
            await logChatMessage(from, 'bot', buttonMsg);
        }
        if (Array.isArray(aiResponse.sendButtonGroups)) {
            for (const group of aiResponse.sendButtonGroups) {
                await sendButtons(from, group.body, group.buttons, { addCancel: group.addCancel !== false });
                let buttonMsg = group.body;
                if (group.buttons) {
                    buttonMsg += '\n' + group.buttons.map(b => `[${b.title}]`).join(' ');
                }
                await logChatMessage(from, 'bot', buttonMsg);
            }
        }

    } catch (err) {
        console.error('❌ Error handling message:', err);
        await sendText(from, "⚠️ We apologize, but a small error occurred. Please try again later.");
    } finally {
        if (sessionLockAcquired) await releaseSessionLock(from);
    }
}

// =============================
// Webhook GET — Meta Verification
// =============================

export const verifyWebhook = (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    console.log(`[WEBHOOK-VERIFY] mode="${mode}" | token="${token}" | expected="${VERIFY_TOKEN}"`);

    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
        console.log('[WEBHOOK-VERIFY] ✅ Verified! Sending challenge back to Meta.');
        return res.status(200).send(challenge);
    }

    console.log('[WEBHOOK-VERIFY] ❌ Verification failed — token mismatch or wrong mode.');
    return res.sendStatus(403);
};

// =============================
// Webhook POST — Incoming Messages
// =============================

export const receiveWebhook = async (req, res) => {
    try {
        const msg = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
        if (!msg) {
            return res.sendStatus(200);
        }

        console.log(`[USER -> BOT] Message ID: ${msg.id}, Text: "${msg.text?.body}"`);

        if (processed.has(msg.id)) {
            console.log(`[USER -> BOT] Duplicate message ID ignored (in-memory): ${msg.id}`);
            return res.sendStatus(200);
        }
        processed.add(msg.id);

        // Database-backed deduplication (for multi-instance serverless concurrency)
        try {
            const { data: chatRow, error: dbErr } = await supabase
                .from('chats')
                .select('messages')
                .eq('customer_phone', msg.from)
                .maybeSingle();

            if (!dbErr && chatRow && Array.isArray(chatRow.messages)) {
                if (chatRow.messages.some(m => m.messageId === msg.id)) {
                    console.log(`[USER -> BOT] Duplicate message ID ignored (DB check): ${msg.id}`);
                    return res.sendStatus(200);
                }
            }
        } catch (dbErr) {
            console.error('❌ Database deduplication check failed:', dbErr.message);
        }

        await handleMessage(msg);
        res.sendStatus(200);
    } catch (err) {
        console.error('❌ Webhook Processing Error:', err.message);
        res.sendStatus(200); // Still respond 200 to prevent Meta from retrying
    }
};

// =============================
// Legacy combined handler (kept for backward compatibility)
// =============================

export const handleWhatsAppWebhook = async (req, res) => {
    if (req.method === 'GET') return verifyWebhook(req, res);
    return receiveWebhook(req, res);
};

// =============================
// Razorpay Payment Integration Helpers
// =============================

export async function createRazorpayPaymentLink(orderId, totalAmount, customerName, customerPhone) {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;

    if (!keyId || !keySecret) {
        console.warn('[Razorpay] Missing RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET. Skipping Razorpay link creation.');
        return null;
    }

    try {
        const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
        const payload = {
            amount: Math.round(totalAmount * 100), // convert to paise
            currency: 'INR',
            accept_partial: false,
            description: `Payment for Order ${orderId}`,
            customer: {
                name: customerName || 'Customer',
                contact: customerPhone || ''
            },
            notify: {
                sms: false,
                email: false
            },
            reminder_enable: false,
            notes: {
                orderId: orderId
            }
        };

        const response = await axios.post('https://api.razorpay.com/v1/payment_links', payload, {
            headers: {
                'Authorization': `Basic ${authHeader}`,
                'Content-Type': 'application/json'
            },
            timeout: 8000
        });

        if (response.data && response.data.short_url) {
            console.log(`[Razorpay] Created payment link successfully: ${response.data.short_url}`);
            return response.data.short_url;
        }

        console.error('[Razorpay] Payment link response was missing short_url:', response.data);
        return null;
    } catch (error) {
        console.error('[Razorpay] Error creating payment link:', error.response?.data || error.message);
        return null;
    }
}

export async function handleRazorpayWebhook(req, res) {
    const signature = req.headers['x-razorpay-signature'];
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    console.log('[Razorpay Webhook] Received webhook event');

    // 1. Signature Verification
    if (webhookSecret) {
        if (!signature) {
            console.error('[Razorpay Webhook] Missing x-razorpay-signature header');
            return res.status(400).send('Missing signature');
        }

        const rawBody = req.rawBody || '';
        const expectedSignature = crypto
            .createHmac('sha256', webhookSecret)
            .update(rawBody)
            .digest('hex');

        if (signature !== expectedSignature) {
            console.error('[Razorpay Webhook] Invalid signature mismatch');
            return res.status(400).send('Invalid signature');
        }
        console.log('[Razorpay Webhook] Signature verified successfully');
    } else {
        console.warn('[Razorpay Webhook] RAZORPAY_WEBHOOK_SECRET is not configured. Signature verification bypassed.');
    }

    // 2. Process Event
    try {
        const eventData = req.body;
        console.log(`[Razorpay Webhook] Event type: ${eventData.event}`);

        if (eventData.event === 'payment_link.paid') {
            const paymentLinkObj = eventData.payload?.payment_link?.entity;
            if (!paymentLinkObj) {
                console.error('[Razorpay Webhook] Missing payment link entity in payload');
                return res.sendStatus(200);
            }

            // Extract Order ID from notes or description
            const orderId = paymentLinkObj.notes?.orderId || paymentLinkObj.description?.match(/ORD-\d+/)?.[0];
            const paymentStatus = paymentLinkObj.status;

            console.log(`[Razorpay Webhook] Payment link for order ${orderId} is ${paymentStatus}`);

            if (orderId && paymentStatus === 'paid') {
                // Find order in Supabase
                const { data: order, error: findError } = await supabase
                    .from('orders')
                    .select('*')
                    .eq('id', orderId)
                    .maybeSingle();

                if (findError) {
                    console.error('[Razorpay Webhook] Database error finding order:', findError.message);
                    return res.sendStatus(200);
                }

                if (!order) {
                    console.error(`[Razorpay Webhook] Order ${orderId} not found in database`);
                    return res.sendStatus(200);
                }

                // If not already confirmed/paid, update status
                if (order.status === 'pending_payment') {
                    const { error: updateError } = await supabase
                        .from('orders')
                        .update({ status: 'confirmed' })
                        .eq('id', orderId);

                    if (updateError) {
                        console.error('[Razorpay Webhook] Database error updating status:', updateError.message);
                        return res.sendStatus(200);
                    }
                    console.log(`[Razorpay Webhook] Successfully updated order ${orderId} status to 'confirmed'`);

                    // Send WhatsApp success message to customer
                    const customerPhone = order.customer_phone;
                    if (customerPhone) {
                        const successMsg = `✅ *Payment Received!*\n\nYour Order *${orderId}* has been paid successfully and is now confirmed! 🛍️\n\nWe are preparing your items for delivery. Thank you for shopping with us! ❤️`;
                        await sendText(customerPhone, successMsg);
                        await logChatMessage(customerPhone, 'bot', successMsg);
                        console.log(`[Razorpay Webhook] Sent payment confirmation WhatsApp message to ${customerPhone}`);
                    }
                } else {
                    console.log(`[Razorpay Webhook] Order ${orderId} was already in status: ${order.status}`);
                }
            }
        }

        res.sendStatus(200); // Always return 200 to acknowledge webhook receipt
    } catch (err) {
        console.error('[Razorpay Webhook] Processing error:', err);
        res.sendStatus(200);
    }
}
