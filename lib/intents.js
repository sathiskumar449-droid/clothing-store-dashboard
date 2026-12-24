// lib/intents.js
//
// This file is for NEW intents added going forward. Existing intents stay in
// api/webhook.js. When adding a new intent, add it here — never in webhook.js —
// to keep the growing complexity isolated.
//
// detectNewFaqIntent(text, session) is checked BEFORE api/webhook.js's existing
// detectIntent(), so anything matched here takes priority. It returns a reply
// object in the same shape webhook.js already returns for FAQ-style replies
// (e.g. { replyText, sendImages, sendButtons }), or null if nothing matches —
// in which case webhook.js falls through to its existing behavior unchanged.
//
// Because matches here run first, a matcher must return null for any message
// it doesn't want to fully own — otherwise it silently shadows an existing,
// already-tuned reply in webhook.js's detectIntent/handleIntent chain.

import { supabase } from './supabase.js';
import { addWhatsAppUTM, SIZE_QTY_STRUCTURED_STATES, buildGuidedFallbackReply } from './utils.js';
import { getCategoryUrl } from './categoryUrls.js';
// Circular import (api/webhook.js imports detectNewFaqIntent from this file) — safe here because
// every one of these is only ever called from inside a matcher function at request time, never at
// this module's own top-level evaluation, so by the time any of them actually runs both modules
// have finished loading. Reusing buildSpecificProductReply directly (rather than duplicating its
// formatting AND getProductImageUri's ~50-line fuzzy image-fallback chain that it calls internally)
// keeps a single source of truth — see matchColorQuery below.
import {
    getParentCategory, buildSpecificProductReply,
    extractParenColor, searchTermMatches, COLOR_KEYWORDS, COMPOUND_COLOR_KEYWORDS,
    prepareProductsPageResponse
} from '../api/webhook.js';

// ─── Local matcher functions (one per intent, checked in priority order) ───

// Smoke test to verify the lib/intents.js -> webhook.js wiring end-to-end.
// Remove or repurpose once the wiring has been confirmed in production.
function matchTestPing(t) {
    if (t === 'test-intents-ping') {
        return { replyText: '🏓 New intents file is working!', sendImages: [] };
    }
    return null;
}

// ─── SIZE-BASED PRODUCT ROUTING ───
// A customer often just types a bare size ("38", "M", "large") expecting a helpful salesperson to
// point them at the right category. NUMBER sizes (waist/chest measurements) only ever mean Pants;
// LETTER sizes are ambiguous between Shirts and T-Shirts, so those either reuse whatever category
// the customer was just looking at (session.selectedParentCategory, set by api/webhook.js's
// category/search flows) or ask which one before answering.

const PANTS_NUMBER_MIN = 26;
const PANTS_NUMBER_MAX = 50;
const PANTS_NUMBER_PHRASE_PATTERN = /\bsize\s*[:\-]?\s*(\d{2})\b|\b(\d{2})\s*size\b/i;

// Extracts a waist-size number (26-50) from a bare "38" or "size 38"/"38 size" phrase. Returns
// null for anything else, including numbers outside that plausible range — so it never swallows
// an unrelated bare number (a subcategory-list index, a partial phone number, an order ID, etc.).
function extractPantsNumberSize(t) {
    const trimmed = (t || '').trim();
    let n = null;
    if (/^\d{2}$/.test(trimmed)) {
        n = parseInt(trimmed, 10);
    } else {
        const m = trimmed.match(PANTS_NUMBER_PHRASE_PATTERN);
        if (m) n = parseInt(m[1] || m[2], 10);
    }
    return (n !== null && n >= PANTS_NUMBER_MIN && n <= PANTS_NUMBER_MAX) ? n : null;
}

// Distinctive multi-letter tokens (XL, XXL, 2XL, 3XL, XS, XXXL) are safe to match anywhere in the
// message. Single-letter S/M/L are only accepted bare (the WHOLE message) or paired with the word
// "size", since a stray "s"/"m"/"l" inside ordinary text is too easy to misread as a size. Full
// words (small/medium/large/"extra large"/"extra small") are accepted too since customers often
// type those instead of the letter.
const LETTER_TOKEN_PATTERN = /\b(xxxl|xxl|3xl|2xl|xl|xs)\b/i;
const LETTER_SML_WITH_WORD_PATTERN = /\bsize\s*[:\-]?\s*(s|m|l)\b|\b(s|m|l)\s*size\b/i;
const LETTER_WORD_MAP = { 'extra small': 'XS', small: 'S', medium: 'M', large: 'L', 'extra large': 'XL' };

function extractLetterSize(t) {
    const trimmed = (t || '').trim().toLowerCase();
    if (!trimmed) return null;
    for (const [word, code] of Object.entries(LETTER_WORD_MAP)) {
        if (trimmed === word || trimmed === `${word} size`) return code;
    }
    const tokenMatch = trimmed.match(LETTER_TOKEN_PATTERN);
    if (tokenMatch) return tokenMatch[1].toUpperCase();
    if (/^(s|m|l)$/i.test(trimmed)) return trimmed.toUpperCase();
    const smlMatch = trimmed.match(LETTER_SML_WITH_WORD_PATTERN);
    if (smlMatch) return (smlMatch[1] || smlMatch[2]).toUpperCase();
    return null;
}

function get2XLShirtProducts(products) {
    if (!Array.isArray(products) || products.length === 0) return [];

    // First try: exact category match for 2XL Shirts
    const catMatches = products.filter(p => {
        if (Number(p.stock) <= 0) return false;
        const cats = Array.isArray(p.categories) && p.categories.length > 0 ? p.categories : [p.category];
        return cats.some(c => {
            const cl = (c || '').toLowerCase().trim();
            return cl === '2xl shirts' || cl === '2xl shirt' || cl === 'xxl shirts' || cl === 'xxl shirt';
        });
    });

    if (catMatches.length > 0) return catMatches;

    // Fallback: any product containing 2xl/xxl in category or name that is a shirt
    return products.filter(p => {
        if (Number(p.stock) <= 0) return false;
        const cat = (p.category || '').toLowerCase();
        const cats = (Array.isArray(p.categories) ? p.categories : []).map(c => (c || '').toLowerCase());
        const name = (p.name || '').toLowerCase();

        const has2XL = cat.includes('2xl') || cat.includes('xxl') ||
                       cats.some(c => c.includes('2xl') || c.includes('xxl')) ||
                       name.includes('2xl') || name.includes('xxl');
        if (!has2XL) return false;

        const isNotShirt = cat.includes('t-shirt') || cat.includes('tshirt') ||
                           cats.some(c => c.includes('t-shirt') || c.includes('tshirt')) ||
                           name.includes('t-shirt') || name.includes('tshirt') ||
                           cat.includes('pant') || cats.some(c => c.includes('pant')) || name.includes('pant') ||
                           cat.includes('short') || cats.some(c => c.includes('short')) || name.includes('short');
        return !isNotShirt;
    });
}

async function build2XLShirtsResponse(session, products) {
    const twoXLProducts = get2XLShirtProducts(products);

    if (session) {
        session.selectedParentCategory = 'Shirts';
        session.selectedSubCategory = '2XL Shirts';
        session.state = 'AWAITING_SUBCATEGORY_SELECTION';
    }

    if (twoXLProducts.length > 0 && typeof prepareProductsPageResponse === 'function') {
        const activeSession = session || {};
        activeSession.selectedParentCategory = 'Shirts';
        activeSession.selectedSubCategory = '2XL Shirts';
        activeSession.state = 'AWAITING_SUBCATEGORY_SELECTION';
        activeSession.searchProducts = twoXLProducts;

        return await prepareProductsPageResponse(
            activeSession,
            products,
            '👔 2XL Shirts',
            { subCategoryDisplayName: '2XL Shirts' }
        );
    }

    return {
        replyText: sizeCategoryReplyText('👔', '2XL Shirts', getCategoryUrl('2xl shirts')),
        sendImages: []
    };
}

const sizeCategoryReplyText = (emoji, name, link) =>
    `${emoji} ${name} இந்த size-la இருக்கு! 👇 எல்லா options பாக்க link click பண்ணுங்க:\n${link}`;

const ASK_SHIRT_OR_TSHIRT_REPLY = `👕 எந்த category size venum?\n1️⃣ Shirt\n2️⃣ T-Shirt\nNumber அனுப்புங்க 👇`;

// Follow-up to ASK_SHIRT_OR_TSHIRT_REPLY: only fires while session.state is armed for it (set by
// matchSizeQuery below when it asks the question). A clean "1"/"2" or typing "shirt"/"t-shirt" answers it;
// anything else means the customer moved on, so this clears the pending flag and hands back the standard guided
// fallback (which also resets state to AWAITING_MAIN_MENU_SELECTION) instead of leaving them stuck
// unable to do anything but answer a question they've abandoned.
async function matchSizeCategoryChoice(t, session, products) {
    if (!session || session.state !== 'AWAITING_SIZE_CATEGORY_CHOICE') return null;

    const trimmed = (t || '').trim().toLowerCase();
    const isTShirtChoice = trimmed === '2' || /\bt[-_\s]*shirts?\b/i.test(trimmed) || /\btshirt(s)?\b/i.test(trimmed);
    const isShirtChoice = trimmed === '1' || (!isTShirtChoice && /\bshirts?\b/i.test(trimmed));

    if (isShirtChoice || isTShirtChoice) {
        session.state = 'AWAITING_SUBCATEGORY_SELECTION';
        const pendingSize = session.pendingLetterSize || extractLetterSize(trimmed);
        const is2XL = pendingSize === '2XL' || pendingSize === 'XXL' || /\b(2xl|xxl)\b/i.test(trimmed);

        if (isShirtChoice) {
            session.selectedParentCategory = 'Shirts';
            if (is2XL) {
                return await build2XLShirtsResponse(session, products);
            }
            return {
                replyText: sizeCategoryReplyText('👔', 'Shirt', getCategoryUrl('shirts')),
                sendImages: []
            };
        } else {
            session.selectedParentCategory = 'T-Shirts';
            return {
                replyText: sizeCategoryReplyText('👕', 'T-Shirt', getCategoryUrl('t-shirts')),
                sendImages: []
            };
        }
    }

    return buildGuidedFallbackReply(session);
}

// Bare-size messages ("38", "M size", "large", "2xl shirt") routed to the right category link. Skipped
// entirely while the session is mid-flow collecting a size/qty for one specific pending product
// (SIZE_QTY_STRUCTURED_STATES) — that free-text reply must reach api/webhook.js's own
// AWAITING_SIZE_SELECTION/AWAITING_PRODUCT_SIZE/AWAITING_PRODUCT_QTY/AWAITING_CART_CONFIRM
// handling, not this. Also returns null for anything that isn't a clean size signal (quantity
// phrases like "4 pieces", measurements like "38 length 46") so those still fall through to
// api/webhook.js's own generic size/qty FAQ reply.
async function matchSizeQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;

    const pantsSize = extractPantsNumberSize(t);
    if (pantsSize !== null) {
        return {
            replyText: `👖 Pants இந்த size-la இருக்கு! 👇 எல்லா options பாக்க link click பண்ணுங்க:\n${getCategoryUrl('pants')}`,
            sendImages: []
        };
    }

    const letterSize = extractLetterSize(t);
    if (letterSize) {
        const isExplicitTShirt = /\bt[-_\s]*shirts?\b/i.test(t) || /\btshirt(s)?\b/i.test(t);
        const isExplicitShirt = !isExplicitTShirt && /\bshirts?\b/i.test(t);

        const context = isExplicitTShirt
            ? 'T-Shirts'
            : isExplicitShirt
                ? 'Shirts'
                : (session && (session.selectedParentCategory === 'Shirts' || session.selectedParentCategory === 'T-Shirts')
                    ? session.selectedParentCategory
                    : null);

        if (context) {
            const is2XL = letterSize === '2XL' || letterSize === 'XXL' || /\b(2xl|xxl)\b/i.test(t);
            if (context === 'Shirts' && is2XL) {
                return await build2XLShirtsResponse(session, products);
            }
            if (session) session.selectedParentCategory = context;
            const emoji = context === 'Shirts' ? '👔' : '👕';
            return {
                replyText: sizeCategoryReplyText(emoji, context, getCategoryUrl(context === 'Shirts' ? 'shirts' : 't-shirts')),
                sendImages: []
            };
        }
        if (session) {
            session.state = 'AWAITING_SIZE_CATEGORY_CHOICE';
            session.pendingLetterSize = letterSize;
        }
        return { replyText: ASK_SHIRT_OR_TSHIRT_REPLY, sendImages: [] };
    }

    return null;
}

// ─── COLOUR-CONTEXT PRODUCT ROUTING ───
// A customer who just viewed/asked about a category and then sends a bare colour ("Dark green",
// "Black") means "in THAT category". Without scoping, the existing free-text SEARCH in
// api/webhook.js scores colour words against the WHOLE catalog and can return a product from a
// completely different subcategory that happens to share the colour word (e.g. "cargo track (lime
// green)" for a customer who was just looking at Cotton Pants and typed "dark green").

// "dark"/"light" prefix a base colour word customers use that COLOR_KEYWORDS/COMPOUND_COLOR_KEYWORDS
// don't literally contain (the catalog might list "Olive Green", not "Dark Green") — extractColorOnlyTerm
// returns both the full phrase (tried first, for an exact/near match) and the bare base colour word
// (tried second, so "dark green" still finds "Olive Green" within the category instead of no match
// at all or a cross-category guess).
const COLOR_INTENSIFIERS = ['dark', 'light'];

// Returns { full, base } when the ENTIRE trimmed message is just a colour phrase — never a partial
// match — so "cotton pant black" (a real product query) is left alone for normal SEARCH to handle.
function extractColorOnlyTerm(t) {
    const trimmed = (t || '').trim().toLowerCase();
    if (!trimmed) return null;
    if (COMPOUND_COLOR_KEYWORDS.includes(trimmed)) return { full: trimmed, base: trimmed };
    if (COLOR_KEYWORDS.includes(trimmed)) return { full: trimmed, base: trimmed };
    for (const intensifier of COLOR_INTENSIFIERS) {
        const prefix = `${intensifier} `;
        if (trimmed.startsWith(prefix)) {
            const rest = trimmed.slice(prefix.length);
            if (COLOR_KEYWORDS.includes(rest) || COMPOUND_COLOR_KEYWORDS.includes(rest)) {
                return { full: trimmed, base: rest };
            }
        }
    }
    return null;
}

// In-stock products to search: the exact subcategory the customer was just looking at
// (session.selectedSubCategory, e.g. "Cotton Pants") takes priority over the broader parent group
// (session.selectedParentCategory, e.g. "Pants") — Cotton Pants and Track Pants share the same
// parent, so parent-only scoping would still let a colour resolve to the wrong subcategory. Returns
// an empty array (never the whole catalog) when there's no context at all, so the caller can tell
// "no context" apart from "context but zero products" and fall through cleanly either way.
function getContextCategoryProducts(session, products) {
    if (!session) return [];
    const inStock = (products || []).filter(p => Number(p.stock) > 0);
    if (session.selectedSubCategory) {
        const scoped = inStock.filter(p => p.category === session.selectedSubCategory ||
            (Array.isArray(p.categories) && p.categories.includes(session.selectedSubCategory)));
        if (scoped.length > 0) return scoped;
    }
    if (session.selectedParentCategory) {
        return inStock.filter(p => getParentCategory(p.category) === session.selectedParentCategory);
    }
    return [];
}

// Mirrors api/webhook.js's own SEARCH-case colour match exactly (parenthesised colour is
// authoritative; falls back to the looser searchTermMatches only when no product in this category
// carries a parenthesised colour at all) so a category-scoped match looks identical to the
// unscoped one a customer would get by asking with the product name attached. Returns null —
// never an arbitrary first product — when nothing in categoryProducts matches term, so a caller
// trying `full` then `base` can tell "no match" apart from "matched" cleanly.
function findColorMatchInCategory(term, categoryProducts) {
    const parenFiltered = categoryProducts.filter(p => {
        const parenColor = extractParenColor(p.name);
        return parenColor && parenColor.includes(term);
    });
    const colorFiltered = parenFiltered.length > 0
        ? parenFiltered
        : categoryProducts.filter(p => searchTermMatches(p, term));

    if (colorFiltered.length === 0) return null;
    const exactParenMatch = colorFiltered.find(p => extractParenColor(p.name) === term);
    return exactParenMatch || colorFiltered[0];
}

// Bare-colour messages ("Dark green", "Black") answered with a specific product from whatever
// category the customer was just looking at. Returns null — deferring entirely to api/webhook.js's
// existing unscoped SEARCH colour handling — in every case where this can't confidently answer:
// no colour-only message, no category context at all, or a colour that genuinely isn't in that
// category (never falls back to "closest" product outside the category, and never picks the first
// product in the category as a guess).
function matchColorQuery(t, session, products) {
    const colorInfo = extractColorOnlyTerm(t);
    if (!colorInfo) return null;

    const categoryProducts = getContextCategoryProducts(session, products);
    if (categoryProducts.length === 0) return null;

    const match = findColorMatchInCategory(colorInfo.full, categoryProducts) ||
        (colorInfo.base !== colorInfo.full ? findColorMatchInCategory(colorInfo.base, categoryProducts) : null);
    if (!match) return null;

    return buildSpecificProductReply(match, products);
}

async function getCouponSettings() {
    const { data, error } = await supabase
        .from('store_settings')
        .select('coupon_code, coupon_enabled, free_shipping_with_coupon')
        .eq('id', 1)
        .single();

    if (error || !data) {
        console.error('[intents] getCouponSettings: store_settings lookup failed', error);
        return null;
    }
    return data;
}

// Fully owns any coupon-code question, whether or not a coupon is currently
// active. Must never return null for a coupon keyword match — webhook.js's
// own "discount"/"coupon"/"offer" keyword match (detectIntent ~line 3110 and
// the FAQ chain ~line 5524) would otherwise catch it with an unrelated
// "fixed pricing" reply, since those checks run right after this one returns
// null. Wrapped in try/catch so a thrown error (not just a returned Supabase
// error) still yields a coupon-specific reply instead of falling through.
async function matchCouponCode(t) {
    console.log('[intents] matchCouponCode: checking text =', JSON.stringify(t));

    const keywords = [
        'coupon', 'coupen', 'coupon code', 'coupen code',
        'discount code', 'offer code', 'promo code', 'code iruka', 'offer'
    ];
    if (!keywords.some(k => t.includes(k))) return null;

    try {
        const settings = await getCouponSettings();

        if (!settings) {
            return {
                replyText: "🎟️ Sorry, I couldn't check our current offers right now. Please try again shortly, or contact us directly.",
                sendImages: []
            };
        }

        if (!settings.coupon_enabled || !settings.coupon_code) {
            return {
                replyText: "🎟️ No active coupon right now, but keep an eye out — we run offers often! 😊",
                sendImages: []
            };
        }

        const shippingLine = settings.free_shipping_with_coupon
            ? '🚚 Use this code for *FREE shipping*!'
            : '🛒 Use this code to get a discount!';

        return {
            replyText: `🎟️ Yes! We have an active offer right now:\n\n*Coupon Code: ${settings.coupon_code}*\n\n${shippingLine}\n\nEnter it at checkout to apply it automatically. ✅`,
            sendImages: []
        };
    } catch (err) {
        console.error('[intents] matchCouponCode: unexpected error', err);
        return {
            replyText: "🎟️ Sorry, I couldn't check our current offers right now. Please try again shortly, or contact us directly.",
            sendImages: []
        };
    }
}

function matchOrderDelivery(t) {
    const keywords = [
        // Bare 'track' was removed — it matched product searches for Track Pants (e.g. "track
        // pant", "Adidas Popcorn Track Pant") as a false positive, hijacking them into this FAQ
        // before they ever reached product search. 'tracking' alone is unambiguous enough to
        // keep, and the phrases below cover the legitimate "track my order" intent without the
        // bare word.
        'order status', 'delivery', 'tracking',
        'track order', 'track my order', 'order track',
        'track panniten', 'track status', 'package track', 'parcel track',
        'order eppo varum', 'parcel eppo', 'kada varum',
        'order varudha', 'dispatch', 'shipped',
        'order reach', 'delivery days', 'evalo days',
        'working days', 'order update', 'parcel status',
        'order check', 'status check', 'order enquiry',
        '7-9 days', '5-7 days', 'delivery time',
        'order panniten', 'order achu', 'order confirm',
        'when will', 'delivery date', 'receive',
        'parcel varum', 'speed post', 'courier',
        'eppo receive', 'receive agum', 'receive agula',
        'varala innu', 'innu varala', 'order varala',
        'parcel varala', 'innu receive', 'still not received',
        'not received', 'not delivered', 'varala',
        'varale', 'receive aagala', 'receive aagula',
        'kadaikalai', 'kadaikala', 'pacel', 'parsil',
        'order innu', 'innu order', 'eppo varum',
        'எப்போ வரும்', 'வரலை', 'வரல',
        'when i receive', 'when will i get my order', 'delivery eppo',
        'product eppo varum', 'how many days for delivery'
    ];
    if (!keywords.some(k => t.includes(k))) return null;

    return {
        replyText: "📦 *Order Status & Delivery Info:*\n\n⏱️ *Delivery Time:*\n- Tamil Nadu — 5-7 working days\n- Other states — 7-9 working days\n\n📲 *Tracking:*\nOrder complete aana piragu tracking ID உங்கள் mobile number ku SMS வரும்!\n\n📞 *Order Enquiries:*\n- +91 8825325096\n- +91 7418755096\n🕘 Available: 9 AM – 7 PM",
        sendImages: []
    };
}

function matchContact(t) {
    const keywords = [
        'contact', 'number', 'phone', 'call',
        'number kudunga', 'number sollu', 'number send',
        'contact pannuvathu', 'reach pannuvathu',
        'how to contact', 'support number',
        'customer care', 'helpline', 'call panna',
        'number iruka', 'contact details',
        'phone number', 'mobile number',
        '8668066503', '8825325096'
    ];
    if (!keywords.some(k => t.includes(k))) return null;

    return {
        replyText: "📞 *Contact Our Team:*\n\n- +91 8825325096\n- +91 7418755096\n\n🕘 Available: 9 AM – 7 PM\n\nநாங்க உங்களுக்கு help பண்ண ready! 😊",
        sendImages: []
    };
}

function matchCollection(t) {
    const keywords = [
        'collection', 'collections', 'collection pakalam',
        'collection pakalama', 'collection iruka',
        'collection kaattu', 'collection sollu',
        'new collection', 'latest collection',
        'என்ன collection', 'collection paru',
        'collection venum', 'dress collection',
        'shirt collection', 'pants collection',
        'collection pakka', 'what collection'
    ];
    if (!keywords.some(k => t.includes(k))) return null;

    return {
        replyText: `👕 ஆமா sir! நம்ம Super Collections-ல நிறைய \ncollections இருக்கு! 😊\n\nகீழே உள்ள categories choose பண்ணுங்க:\n\n1️⃣ Shirts\n2️⃣ T-Shirts  \n3️⃣ Pants\n4️⃣ Track Pants\n5️⃣ Imported Shorts\n6️⃣ New Arrivals\n\nஉங்களுக்கு பிடிச்ச category number reply பண்ணுங்க,\nஇல்லன்னா நேரடியா website visit பண்ணுங்க:\n🌐 ${addWhatsAppUTM('https://supercollections.in/shop/')}`,
        sendImages: []
    };
}

function matchOrderGuidance(t) {
    const keywords = [
        'order epdi', 'order panna', 'how to order',
        'order pannuvathu epdi', 'order guide', 'purchase',
        'buy panna', 'order panrathu', 'epaddi order',
        'order viduvadhu', 'order process', 'order steps',
        'order panlama', 'order pannalam'
    ];
    if (!keywords.some(k => t.includes(k))) return null;

    return {
        replyText: "🛍️ Order panna romba simple sir!\n\n📹 *Indha video parunga — step by step காட்டியிருக்கோம்:*\nhttps://youtube.com/shorts/7FRdStr8AKk\n\nEdhavadhu doubt irundha:\n📞 *8825325096 / 7418755096* contact pannunga! 😊",
        sendImages: []
    };
}

// ─── TRACK PANTS / 3PCS TRACK PANTS ROUTING ───
// When customer asks for "track pant", "3pcs track pant", "3pcs trak pant", etc.,
// route directly to the 3pcs Track Pants showcase image grid and product URL.
function isTrackPantsQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    // Exclude other specific subcategories of track pants
    if (clean.includes('popcorn') || clean.includes('adidas')) return false;
    if (clean.includes('baggy')) return false;
    if (clean.includes('cargo')) return false;
    if (clean.includes('jogger') || clean.includes('gap')) return false;
    if (clean.includes('lycra')) return false;
    if (clean.includes('white')) return false;

    // Check for 3pcs / 3 pcs / 3pc variations
    const is3pcs = /\b3\s*pcs?\b/.test(clean) || /\b3\s*piece(s)?\b/.test(clean) || clean.includes('3pcs') || clean.includes('3pc');

    // Check for track / trak / tac / tarck variations
    const isTrack = /\btracks?\b/.test(clean) || /\btraks?\b/.test(clean) || /\btrach\b/.test(clean) || /\btarcks?\b/.test(clean) || /\btacs?\b/.test(clean);
    const isPant = /\bpants?\b/.test(clean) || /\bphants?\b/.test(clean);

    // If customer says 3pcs track / 3pcs track pant / 3pcs pant / 3pcs trak / 3pcs
    if (is3pcs && (isTrack || isPant || clean === '3pcs' || clean === '3 pcs' || clean === '3pc')) return true;

    // If customer says track pant / track pants / trak pant / tac pant
    if (isTrack && isPant) return true;

    // Bare "track", "tracks", "trak", "tac", "track collection"
    if (isTrack && !isPant) {
        const words = clean.split(' ').filter(w => !['iruka', 'irukka', 'iruku', 'venum', 'vendum', 'kaatu', 'kaattunga', 'anuppu', 'anuppunga', 'collection', 'collections', 'show', 'send', 'bro', 'sir', 'madam', 'anna'].includes(w));
        if (words.length === 1 && ['track', 'tracks', 'trak', 'traks', 'tac', 'tacs', 'tarck'].includes(words[0])) {
            return true;
        }
    }

    return false;
}

async function matchTrackPantsQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isTrackPantsQuery(t)) return null;

    // Prioritize the exact "Track Pants" primary category (the 4 live 3 Pc Track Pant products on website)
    // without pulling in old subcategories (Adidas Popcorn, GAP Jogger) that merely have 'Track Pants' as a parent tag
    let trackProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        p.category === 'Track Pants'
    );

    if (trackProducts.length === 0) {
        trackProducts = (products || []).filter(p =>
            Number(p.stock) > 0 &&
            (p.category === '3pcs Track Pants' ||
             (Array.isArray(p.categories) && p.categories.includes('3pcs Track Pants')) ||
             (p.name || '').toLowerCase().includes('3pcs track pant'))
        );
    }

    // Fallback to any track pant if both lists are empty
    if (trackProducts.length === 0) {
        trackProducts = (products || []).filter(p =>
            Number(p.stock) > 0 &&
            ((p.category || '').toLowerCase().includes('track') ||
             (p.name || '').toLowerCase().includes('track'))
        );
    }

    if (trackProducts.length === 0) return null;

    // Sort newest first
    trackProducts.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    if (session) {
        session.selectedParentCategory = 'Track Pants';
        session.selectedSubCategory = 'Track Pants';
        session.searchProducts = trackProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '🏃 Track Pants',
        { subCategoryDisplayName: 'Track Pants' }
    );
}

// ─── LYCRA SHORTS ROUTING ───
// When customer asks for "lycra shorts", "lycra short", "lycra shot", "short lycra", etc.,
// route directly to the Lycra Shorts showcase image and product URL.
function isLycraShortsQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    const hasLycra = clean.includes('lycra') || clean.includes('laycra') || clean.includes('likra') || clean.includes('licra');
    if (!hasLycra) return false;

    const hasShort = /\b(shorts?|shots?|sots?)\b/.test(clean) || clean.includes('short') || clean.includes('shot');
    if (!hasShort) return false;

    // If customer asks for a specific color with lycra shorts (e.g. "lycra shorts black"),
    // let color/specific search handle it so they get the specific product card
    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchLycraShortsQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isLycraShortsQuery(t)) return null;

    let lycraShortsProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase().includes('short') || (p.name || '').toLowerCase().includes('short')) &&
        ((p.category || '').toLowerCase().includes('lycra') ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('lycra'))) ||
         (p.name || '').toLowerCase().includes('lycra'))
    );

    if (lycraShortsProducts.length === 0) {
        lycraShortsProducts = (products || []).filter(p =>
            ((p.category || '').toLowerCase().includes('short') || (p.name || '').toLowerCase().includes('short')) &&
            ((p.category || '').toLowerCase().includes('lycra') ||
             (p.name || '').toLowerCase().includes('lycra'))
        );
    }

    if (lycraShortsProducts.length === 0) return null;

    if (session) {
        session.selectedParentCategory = 'Shorts';
        session.selectedSubCategory = 'Lycra Shorts';
        session.searchProducts = lycraShortsProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '🩳 Lycra Shorts',
        { subCategoryDisplayName: 'Lycra Shorts' }
    );
}

// ─── LYCRA TRACK PANTS ROUTING ───
// When customer asks for "lycra track pant", "lycra tarck pant", "lycra track", "lycra pant", etc.,
// route directly to the Lycra Track Pant showcase image grid and product URL.
function isLycraTrackPantsQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    const hasLycra = clean.includes('lycra') || clean.includes('laycra') || clean.includes('likra') || clean.includes('licra');
    if (!hasLycra) return false;

    // Must NOT be shorts query!
    const hasShort = /\b(shorts?|shots?|sots?)\b/.test(clean) || clean.includes('short') || clean.includes('shot');
    if (hasShort) return false;

    // If customer asks for a specific color with lycra (e.g. "lycra track pant royal blue"),
    // let color/specific search handle it so they get the specific product card
    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchLycraTrackPantsQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isLycraTrackPantsQuery(t)) return null;

    let lycraProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        !((p.category || '').toLowerCase().includes('short')) &&
        !((p.name || '').toLowerCase().includes('short')) &&
        ((p.category || '').toLowerCase().includes('lycra') ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('lycra'))) ||
         (p.name || '').toLowerCase().includes('lycra'))
    );

    if (lycraProducts.length === 0) {
        lycraProducts = (products || []).filter(p =>
            !((p.category || '').toLowerCase().includes('short')) &&
            !((p.name || '').toLowerCase().includes('short')) &&
            ((p.category || '').toLowerCase().includes('lycra') ||
             (p.name || '').toLowerCase().includes('lycra'))
        );
    }

    if (lycraProducts.length === 0) return null;

    if (session) {
        session.selectedParentCategory = 'Track Pants';
        session.selectedSubCategory = 'Lycra Track Pant';
        session.searchProducts = lycraProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '🏃 Lycra Track Pant',
        { subCategoryDisplayName: 'Lycra Track Pant' }
    );
}

// ─── POLO T-SHIRT ROUTING ───
// When customer asks for "polo t shirt", "polo t-shirt", "polo tshirt", "polofit t shirt", "plofot t shirt", "polo", etc.,
// route directly to the Polo T-Shirt showcase image grid and product URL.
function isPoloTShirtQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    // Must NOT be pant, US Polo formal shirt, dry fit, acid wash, or pocket t-shirt
    if (clean.includes('pant') || clean.includes('us polo') || clean.includes('dry fit') || clean.includes('acid wash') || clean.includes('pocket')) {
        return false;
    }

    const hasPoloWord = clean.includes('polo') || clean.includes('plofo') || clean.includes('plofi');
    if (!hasPoloWord) return false;

    const hasTShirtWord = clean.includes('tshirt') || clean.includes('t shirt');
    // If they mention "fit" (e.g. "polo fit" / "polofit"), ONLY treat as Polo T-Shirt if they explicitly also said "t shirt" / "tshirt"
    if ((clean.includes('polofit') || clean.includes('polo fit') || clean.includes('fit')) && !hasTShirtWord) {
        return false;
    }

    // If customer asks for a specific color with polo t-shirt (e.g. "polo t shirt sky blue", "polo black"),
    // let color/specific search handle it so they get the specific product card
    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchPoloTShirtQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isPoloTShirtQuery(t)) return null;

    let poloTShirtProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'polo t-shirt' ||
         (p.category || '').toLowerCase() === 'polo t-shirts' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'polo t-shirt' || (c || '').toLowerCase() === 'polo t-shirts')) ||
         (p.name || '').toLowerCase().startsWith('polo t-shirt -'))
    );

    if (poloTShirtProducts.length === 0) return null;

    if (session) {
        session.selectedParentCategory = 'T-Shirts';
        session.selectedSubCategory = 'Polo T-Shirt';
        session.searchProducts = poloTShirtProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '👕 Polo T-Shirt',
        { subCategoryDisplayName: 'Polo T-Shirt' }
    );
}

// ─── POLOFIT PANT ROUTING ───
// When customer asks for "polofit pant", "polofit pants", "polo fit pant", "polo fit pants", "polofit", "polo fit", etc.,
// route directly to the Polofit Pant showcase image grid and product URL.
function isPolofitPantQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    // Must NOT be t-shirt query
    if (clean.includes('tshirt') || clean.includes('t shirt') || clean.includes('t-shirt') || clean.includes('dry fit') || clean.includes('acid wash')) {
        return false;
    }

    const isPolofit = clean.includes('polofit') || clean.includes('polo fit') || (clean.includes('polo') && (clean.includes('pant') || clean.includes('pants') || clean.includes('fit')));
    if (!isPolofit) return false;

    // If customer asks for a specific color with polofit pant (e.g. "polofit cream", "polofit light grey", "polo fit steel blue"),
    // let color/specific search handle it so they get the specific product card
    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchPolofitPantQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isPolofitPantQuery(t)) return null;

    let polofitProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'polofit pant' ||
         (p.category || '').toLowerCase() === 'polofit' ||
         (p.category || '').toLowerCase() === 'polo fit pant' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'polofit pant' || (c || '').toLowerCase() === 'polo fit pant')) ||
         (p.name || '').toLowerCase().startsWith('polofit pant -') ||
         (p.name || '').toLowerCase().startsWith('polofit pant'))
    );

    if (polofitProducts.length === 0) return null;

    if (session) {
        session.selectedParentCategory = 'Pants';
        session.selectedSubCategory = 'Polofit Pant';
        session.searchProducts = polofitProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '👖 Polofit Pant',
        { subCategoryDisplayName: 'Polofit Pant' }
    );
}

// ─── CARGO TRACK ROUTING ───
// When customer asks for "cargo track", "cargo track pant", "cargo track pants", "cargo tarck", etc.,
// route directly to the Cargo Track showcase image grid and product URL.
function isCargoTrackQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    const isCargo = clean.includes('cargo');
    const isTrack = clean.includes('track') || clean.includes('trak') || clean.includes('tarck');
    if (!isCargo || !isTrack) return false;

    // If customer asks for a specific color with cargo track (e.g. "cargo track charcoal grey"),
    // let color/specific search handle it so they get the specific product card
    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchCargoTrackQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isCargoTrackQuery(t)) return null;

    let cargoTrackProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'cargo track' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'cargo track')) ||
         (p.name || '').toLowerCase().startsWith('cargo track -'))
    );

    if (cargoTrackProducts.length === 0) return null;

    if (session) {
        session.selectedParentCategory = 'Track Pants';
        session.selectedSubCategory = 'Cargo Track';
        session.searchProducts = cargoTrackProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '🏃 Cargo Track',
        { subCategoryDisplayName: 'Cargo Track' }
    );
}

// ─── CHAVA SHIRTS ROUTING ───
// When customer asks for "chava", "chava shirt", "chava shirts", "chava collection", etc.,
// route directly to the Chava Shirts showcase image grid and product URL.
function isChavaShirtsQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    // Must mention chava
    if (!clean.includes('chava')) return false;

    // If customer asks for a specific color with chava (e.g. "chava shirt maroon"),
    // let color/specific search handle it so they get the specific product card
    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchChavaShirtsQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isChavaShirtsQuery(t)) return null;

    let chavaProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase().includes('chava') ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('chava'))) ||
         (p.name || '').toLowerCase().includes('chava'))
    );

    if (chavaProducts.length === 0) {
        chavaProducts = (products || []).filter(p =>
            (p.category || '').toLowerCase().includes('chava') ||
            (p.name || '').toLowerCase().includes('chava')
        );
    }

    if (chavaProducts.length === 0) return null;

    if (session) {
        session.selectedParentCategory = 'Shirts';
        session.selectedSubCategory = 'Chava Shirts';
        session.searchProducts = chavaProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '👔 Chava Shirts',
        { subCategoryDisplayName: 'Chava Shirts' }
    );
}

// ─── PARTY WEAR ROUTING ───
// When customer asks for "party wear", "party wear shirt", "party wear shirts", "partywear", "paryy wear", etc.,
// route directly to the Party Wear showcase image grid and product URL.
function isPartyWearQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    // Match party, partywear, paryy wear, pary wear
    const isParty = clean.includes('party') || clean.includes('partywear') || clean.includes('paryy') || clean.includes('pary wear');
    if (!isParty) return false;

    // If customer asks for a specific color with party wear (e.g. "party wear shirt navy blue", "party wear sky blue"),
    // let color/specific search handle it so they get the specific product card
    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchPartyWearQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isPartyWearQuery(t)) return null;

    // Prioritize active in-stock products in the current "Party Wear Shirt" / "Party Wear" category
    let partyProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        (['party wear shirt', 'party wear'].includes((p.category || '').toLowerCase().trim()) ||
         (Array.isArray(p.categories) && p.categories.some(c => ['party wear shirt', 'party wear'].includes((c || '').toLowerCase().trim()))))
    );

    if (partyProducts.length === 0) {
        partyProducts = (products || []).filter(p =>
            Number(p.stock) > 0 &&
            ((p.category || '').toLowerCase().includes('party') ||
             (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('party'))) ||
             (p.name || '').toLowerCase().includes('party'))
        );
    }

    if (partyProducts.length === 0) return null;

    // Sort descending by id to show latest products first
    partyProducts.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    if (session) {
        session.selectedParentCategory = 'Shirts';
        session.selectedSubCategory = partyProducts[0].category || 'Party Wear Shirt';
        session.searchProducts = partyProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '👔 Party Wear Shirt',
        { subCategoryDisplayName: 'Party Wear Shirt' }
    );
}

// ─── FIFA HOODY ROUTING ───
// When customer asks for "fifa hoody", "fifa hoodie", "fif hoddy", "fif hoody", etc.,
// route directly to the FIFA Hoody showcase image grid and product URL.
function isFifaHoodyQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    const hasFifa = clean.includes('fifa') || /\bfif\b/.test(clean);
    if (!hasFifa) return false;

    const hasHood = clean.includes('hood') || clean.includes('hodd');
    if (!hasHood) return false;

    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchFifaHoodyQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isFifaHoodyQuery(t)) return null;

    let fifaHoodyProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'fifa hoody' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'fifa hoody')) ||
         (p.name || '').toLowerCase().startsWith('fifa hoody'))
    );

    if (fifaHoodyProducts.length === 0) return null;

    // Sort newest first
    fifaHoodyProducts.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    if (session) {
        session.selectedParentCategory = 'Hoodies';
        session.selectedSubCategory = 'FIFA Hoody';
        session.searchProducts = fifaHoodyProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '🧥 FIFA Hoody',
        { subCategoryDisplayName: 'FIFA Hoody' }
    );
}

// ─── HOODIES ROUTING ───
// When customer asks for "hoody", "hoodie", "hoodies", "hoody collection", "hoodies collection", etc.,
// route directly to the Hoodies showcase image grid and product URL.
function isHoodiesQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    // Must NOT be FIFA Hoody query
    if (clean.includes('fifa') || /\bfif\b/.test(clean)) return false;

    const isHoodie = /\bhood(y|ie|ies)?\b/.test(clean) || clean.includes('hoody') || clean.includes('hoodie') || clean.includes('hoodies') || clean.includes('hood');
    if (!isHoodie) return false;

    // If customer asks for a specific color with hoodie (e.g. "navy blue hoodie", "sky blue hoodie", "white hoodie"),
    // let color/specific search handle it so they get the specific product card
    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchHoodiesQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isHoodiesQuery(t)) return null;

    // Prioritize active in-stock products in the new "Hoodies" category
    let hoodieProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'hoodies' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'hoodies')))
    );

    if (hoodieProducts.length === 0) {
        hoodieProducts = (products || []).filter(p =>
            Number(p.stock) > 0 &&
            ((p.category || '').toLowerCase().includes('hood') ||
             (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase().includes('hood'))) ||
             (p.name || '').toLowerCase().includes('hood'))
        );
    }

    if (hoodieProducts.length === 0) return null;

    // Sort descending by id to show latest products first
    hoodieProducts.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    if (session) {
        session.selectedParentCategory = 'Hoodies';
        session.selectedSubCategory = 'Hoodies';
        session.searchProducts = hoodieProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '🧥 Hoodies',
        { subCategoryDisplayName: 'Hoodies' }
    );
}

// ─── COLLAR T-SHIRT & GENERIC T-SHIRT ROUTING ───
// When customer asks for "collar t shirt", "collar t-shirt", "collar tshirt", "collar t shirts", "collar thsirt",
// OR generic "t shirt", "t-shirt", "tshirt", "t shirts" (with no other subcategory/color),
// route directly to the Collar T Shirt showcase image grid and product URL.
function isCollarTShirtQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    if (clean.includes('chinese')) return false;

    const hasTShirt = /\bt\s*shirts?\b/.test(clean) || /\bt\s*shrt?s?\b/.test(clean) || /\btshirts?\b/.test(clean) || /\bthsirts?\b/.test(clean);
    if (!hasTShirt) return false;

    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    if (clean.includes('collar')) return true;

    // Also match generic "t shirt" / "tshirt" / "t-shirt" / "t shirts" (without specific subcategory keywords)
    const specificSubcats = ['polo', 'plofo', 'plofi', 'acid', 'stripe', 'dry', 'zipper', 'sleeveless', 'full', 'half', 'round', 'football', 'high neck', 'white', 'printed', 'fifa', 'side panel', 'oversize', 'drop shoulder', 'pocket', 'v neck'];
    if (specificSubcats.some(kw => clean.includes(kw))) return false;

    const filler = new Set(['iruka', 'irukka', 'iruku', 'venum', 'vendum', 'kaatu', 'kaattunga', 'anuppu', 'anuppunga', 'collection', 'collections', 'show', 'send', 'bro', 'sir', 'madam', 'anna', 'new', 'latest', 't', 'shirt', 'shirts', 'shrt', 'tshirt', 'tshirts', 'thsirt', 'thsirts']);
    const words = clean.split(' ').filter(Boolean);
    return words.length > 0 && words.every(w => filler.has(w));
}

async function matchCollarTShirtQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isCollarTShirtQuery(t)) return null;

    let collarProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'collar t shirt' ||
         (p.category || '').toLowerCase() === 'collar t shirts' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'collar t shirt' || (c || '').toLowerCase() === 'collar t shirts')) ||
         (p.name || '').toLowerCase().startsWith('collar t shirt -'))
    );

    if (collarProducts.length === 0) return null;

    // Sort newest first so latest uploaded Collar T Shirts appear in preview collage
    collarProducts.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    if (session) {
        session.selectedParentCategory = 'T-Shirts';
        session.selectedSubCategory = 'Collar T Shirt';
        session.searchProducts = collarProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '👕 Collar T Shirt',
        { subCategoryDisplayName: 'Collar T Shirt' }
    );
}

// ─── POPCORN TRACK PANT ROUTING ───
// When customer asks for "popcorn track pant", "popcorn track", "popcorm track pant", "popcorm track", etc.,
// route directly to the new Popcorn Track Pant showcase image grid and product URL (without mixing old Adidas Popcorn Track Pant).
function isPopcornTrackQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    const hasPopcorn = clean.includes('popcorn') || clean.includes('popcorm') || clean.includes('popcon') || clean.includes('popcom');
    if (!hasPopcorn) return false;

    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchPopcornTrackQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isPopcornTrackQuery(t)) return null;

    // Prioritize the exact "Popcorn Track Pant" category (5 new products) so old "Adidas Popcorn Track Pant" items don't mix in
    let popcornProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'popcorn track pant' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'popcorn track pant')))
    );

    if (popcornProducts.length === 0) {
        popcornProducts = (products || []).filter(p =>
            Number(p.stock) > 0 &&
            ((p.category || '').toLowerCase().includes('popcorn') ||
             (p.name || '').toLowerCase().includes('popcorn'))
        );
    }

    if (popcornProducts.length === 0) return null;

    // Sort newest first
    popcornProducts.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    if (session) {
        session.selectedParentCategory = 'Track Pants';
        session.selectedSubCategory = 'Popcorn Track Pant';
        session.searchProducts = popcornProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '🏃 Popcorn Track Pant',
        { subCategoryDisplayName: 'Popcorn Track Pant' }
    );
}

// ─── DOUBLE POCKET SHIRT ROUTING ───
// When customer asks for "double pocket shirt", "double pocket", "double piket shirt", etc. (and NOT "check"/"checks"),
// route directly to the Double Pocket Shirt showcase image grid and product URL.
function isDoublePocketShirtQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    // Exclude checks (Double Pocket Checks Shirts is a separate category)
    if (clean.includes('check')) return false;

    const hasDoublePocket = clean.includes('double pocket') || clean.includes('doublepocket') ||
        clean.includes('double piket') || clean.includes('double poket') || clean.includes('double pock');
    if (!hasDoublePocket) return false;

    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchDoublePocketShirtQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isDoublePocketShirtQuery(t)) return null;

    let dpProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'double pocket shirt' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'double pocket shirt')))
    );

    if (dpProducts.length === 0) {
        dpProducts = (products || []).filter(p =>
            Number(p.stock) > 0 &&
            !(p.category || '').toLowerCase().includes('check') &&
            ((p.category || '').toLowerCase().includes('double pocket') ||
             (p.name || '').toLowerCase().includes('double pocket'))
        );
    }

    if (dpProducts.length === 0) return null;

    // Sort newest first
    dpProducts.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    if (session) {
        session.selectedParentCategory = 'Shirts';
        session.selectedSubCategory = 'Double Pocket Shirt';
        session.searchProducts = dpProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '👔 Double Pocket Shirt',
        { subCategoryDisplayName: 'Double Pocket Shirt' }
    );
}

// ─── STRIPE T-SHIRT ROUTING ───
// When customer asks for "stripe t shirt", "stripe t-shirt", "stripe tshirt", "striped t shirt", etc.,
// route directly to the Stripe T Shirt showcase image grid and product URL.
function isStripeTShirtQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    const hasStripe = clean.includes('stripe');
    if (!hasStripe) return false;

    const hasTShirt = clean.includes('tshirt') || clean.includes('t shirt') || clean.includes('thsirt') || clean.includes('tshrt');
    if (!hasTShirt) return false;

    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchStripeTShirtQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isStripeTShirtQuery(t)) return null;

    let stripeProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'stripe t shirt' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'stripe t shirt')))
    );

    if (stripeProducts.length === 0) {
        stripeProducts = (products || []).filter(p =>
            Number(p.stock) > 0 &&
            ((p.category || '').toLowerCase() === 'stripe t shirts' ||
             (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'stripe t shirts')))
        );
    }

    if (stripeProducts.length === 0) return null;

    // Sort newest first
    stripeProducts.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    if (session) {
        session.selectedParentCategory = 'T-Shirts';
        session.selectedSubCategory = 'Stripe T Shirt';
        session.searchProducts = stripeProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '👕 Stripe T Shirt',
        { subCategoryDisplayName: 'Stripe T Shirt' }
    );
}

// ─── 1 INCH STRIPE SHIRT ROUTING ───
// When customer asks for "stripe", "stripe shirt", "stripe shirts", "1 inch stripe", "1 inch stripe shirt", etc.
// (and NOT t-shirt, korean, micro, or double pocket), route directly to 1 Inch Stripe Shirt showcase and URL.
function isOneInchStripeShirtQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    if (clean.includes('tshirt') || clean.includes('t shirt') || clean.includes('thsirt') || clean.includes('tshrt')) return false;
    if (clean.includes('korean') || clean.includes('micro') || clean.includes('double pocket')) return false;

    const hasStripe = clean.includes('stripe');
    if (!hasStripe) return false;

    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchOneInchStripeShirtQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isOneInchStripeShirtQuery(t)) return null;

    let stripeProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === '1 inch stripe shirt' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === '1 inch stripe shirt')))
    );

    if (stripeProducts.length === 0) {
        stripeProducts = (products || []).filter(p =>
            Number(p.stock) > 0 &&
            ((p.category || '').toLowerCase() === 'stripe shirts' ||
             (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'stripe shirts')))
        );
    }

    if (stripeProducts.length === 0) return null;

    stripeProducts.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    if (session) {
        session.selectedParentCategory = 'Shirts';
        session.selectedSubCategory = '1 Inch Stripe Shirt';
        session.searchProducts = stripeProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '👔 1 Inch Stripe Shirt',
        { subCategoryDisplayName: '1 Inch Stripe Shirt' }
    );
}

// ─── WHITE TRACK PANT ROUTING ───
// When customer asks for "white track", "white track pant", "white track pants", etc.,
// route directly to the White Track Pant product image and URL.
function isWhiteTrackQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    if (!clean.includes('white')) return false;
    const hasTrack = /\b(tracks?|traks?|tarcks?|trach)\b/.test(clean) || clean.includes('track') || clean.includes('trak') || clean.includes('tarck');
    if (!hasTrack) return false;

    return true;
}

async function matchWhiteTrackQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isWhiteTrackQuery(t)) return null;

    let whiteTrackProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'white track pant' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'white track pant')) ||
         (p.name || '').toLowerCase().includes('white track'))
    );

    if (whiteTrackProducts.length === 0) return null;

    if (session) {
        session.selectedParentCategory = 'Track Pants';
        session.selectedSubCategory = 'White Track Pant';
        session.searchProducts = whiteTrackProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '🏃 White Track Pant',
        { subCategoryDisplayName: 'White Track Pant' }
    );
}

// ─── LINEN SHIRT ROUTING ───
// When customer asks for "linen", "linen shirt", "linen shirts", "lenin", "lenin shirt", etc.
// (and NOT "korean", "pant", "half", "cotton", "plain", "full sleeve"), route directly to Linen Shirt.
function isLinenShirtQuery(t) {
    const clean = (t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    if (clean.includes('korean') || clean.includes('pant') || clean.includes('half') ||
        clean.includes('cotton') || clean.includes('plain') || clean.includes('full sleeve')) {
        return false;
    }

    const hasLinen = /\b(linen|lenin)\b/.test(clean);
    if (!hasLinen) return false;

    const hasColor = COLOR_KEYWORDS.some(c => clean.includes(c)) || COMPOUND_COLOR_KEYWORDS.some(c => clean.includes(c));
    if (hasColor) return false;

    return true;
}

async function matchLinenShirtQuery(t, session, products) {
    if (session && SIZE_QTY_STRUCTURED_STATES.includes(session.state)) return null;
    if (!isLinenShirtQuery(t)) return null;

    // Route "linen shirt" / "linen" to the featured Korean Linen Shirt Yellow product & link
    const yellowLinen = [...(products || [])]
        .filter(p =>
            Number(p.stock) > 0 &&
            ((p.name || '').toLowerCase().includes('korean linen shirt yellow') ||
             (p.category || '').toLowerCase() === 'korean linen shirt yellow')
        )
        .sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0))[0];

    if (yellowLinen) {
        if (session) {
            session.selectedParentCategory = 'Shirts';
            session.selectedSubCategory = 'Korean Linen Shirt Yellow';
            session.searchProducts = [yellowLinen];
            session.state = "AWAITING_SUBCATEGORY_SELECTION";
        }
        return buildSpecificProductReply(yellowLinen, products, {
            url: addWhatsAppUTM('https://www.supercollections.in/product/korean-linen-shirt-yellow/')
        });
    }

    let linenProducts = (products || []).filter(p =>
        Number(p.stock) > 0 &&
        ((p.category || '').toLowerCase() === 'linen shirt' ||
         (Array.isArray(p.categories) && p.categories.some(c => (c || '').toLowerCase() === 'linen shirt')))
    );

    if (linenProducts.length === 0) return null;

    // Sort newest first
    linenProducts.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    if (session) {
        session.selectedParentCategory = 'Shirts';
        session.selectedSubCategory = 'Linen Shirt';
        session.searchProducts = linenProducts;
        session.state = "AWAITING_SUBCATEGORY_SELECTION";
    }

    return await prepareProductsPageResponse(
        session,
        products,
        '👔 Linen Shirt',
        { subCategoryDisplayName: 'Linen Shirt' }
    );
}

export async function detectNewFaqIntent(text, session, products) {
    const t = (text || '').toLowerCase().trim();

    return (
        matchTestPing(t) ||
        (await matchLycraShortsQuery(t, session, products)) ||
        (await matchWhiteTrackQuery(t, session, products)) ||
        (await matchFifaHoodyQuery(t, session, products)) ||
        (await matchHoodiesQuery(t, session, products)) ||
        (await matchCollarTShirtQuery(t, session, products)) ||
        (await matchPopcornTrackQuery(t, session, products)) ||
        (await matchDoublePocketShirtQuery(t, session, products)) ||
        (await matchStripeTShirtQuery(t, session, products)) ||
        (await matchOneInchStripeShirtQuery(t, session, products)) ||
        (await matchLinenShirtQuery(t, session, products)) ||
        (await matchPoloTShirtQuery(t, session, products)) ||
        (await matchPolofitPantQuery(t, session, products)) ||
        (await matchCargoTrackQuery(t, session, products)) ||
        (await matchPartyWearQuery(t, session, products)) ||
        (await matchLycraTrackPantsQuery(t, session, products)) ||
        (await matchTrackPantsQuery(t, session, products)) ||
        (await matchChavaShirtsQuery(t, session, products)) ||
        (await matchSizeCategoryChoice(t, session, products)) ||
        (await matchSizeQuery(t, session, products)) ||
        matchColorQuery(t, session, products) ||
        (await matchCouponCode(t)) ||
        matchOrderDelivery(t) ||
        matchContact(t) ||
        matchCollection(t) ||
        matchOrderGuidance(t) ||
        null
    );
}
