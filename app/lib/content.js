// Editable site content (table: site_content). Each page's content is a JSON
// blob stored under a key. Views read via get(key) which merges saved values
// over the defaults below, so pages render sensible copy before anything is
// edited and only overridden fields change.
const db = require('../db/database');
const ttl = require('./ttl'); // short in-memory read cache; writes below bust it

// Default copy — mirrors what the templates historically hard-coded, so the
// storefront looks identical until an admin edits it.
const DEFAULTS = {
  home: {
    hero_eyebrow: 'Inspired by the Northern Lights',
    hero_title: 'Born of the aurora.',
    hero_text: 'Skincare and makeup formulated around the colors of the aurora borealis — glow that shifts like light across the sky.',
    hero_cta: 'Shop the Collection',
    hero_image: '',
    bestsellers_title: 'Bestsellers',
    bestsellers_text: 'Our most-loved essentials.',
    // Which sections appear (the hero always does). Hidden sections are not rendered at all.
    show_strip: true, show_bestsellers: true, show_aurora: true, show_collections: true,
    show_story: true, show_ritual: true, show_voices: true,
    // The Northern Light chapter: *word* is shown in italics.
    aurora_eyebrow: 'The Northern Light',
    aurora_line1: 'Light is *never* one color.',
    aurora_line2: '*Neither* is skin.',
    aurora_line3: 'Auréalis is made to let it *move.*',
    aurora_link: 'Discover the collection →',
    story_quote: '“The aurora taught us that light is never one color. Every formula moves through emerald, teal and violet the way the sky does.”',
    story_link: 'Our Story →',
    ritual_eyebrow: 'Your Ritual',
    ritual_title: 'Choose your steps. We will keep the order.',
    ritual_hint: 'Pick two or more',
  },
  // Site-wide behaviour: the first-visit entrance, ambient sound, the hero loop video.
  site: {
    intro_enabled: true,
    intro_tagline: 'Step into the light.',
    sound_default: true,
    hero_video_enabled: true,
    // The ambient-sound track the admin uploaded (set only by the upload route, never by a form: see routes/admin.js).
    // Blank = the built-in synthesised pad.
    music_url: '',
    music_name: '',
    // The floating WhatsApp help button (digits with country code, e.g. 201001234567). Blank = no button.
    whatsapp: '',
    // One line about delivery time, shown on product pages and in the bag (e.g. "Delivered in 2–4 working days"). Blank = not shown.
    delivery_note: '',
  },
  // Checkout payment options besides cash on delivery. InstaPay orders are still placed in Sariee as cash on delivery
  // (Sariee has no other method), so the storefront marks them and tells the customer how to transfer.
  payment: {
    // Card payments through Fawaterak (lib/payments.js). Only offered when the FAWATERAK_* credentials are also set.
    card_enabled: false,
    card_title: 'Card',
    card_tagline: 'Pay online, securely',
    instapay_enabled: false,
    instapay_title: 'InstaPay',
    instapay_tagline: 'Pay by instant transfer',
    instapay_handle: '',
    instapay_name: '',
    instapay_bank: '',
    instapay_instructions: 'After you place your order, open the InstaPay app (or your bank app) and send the **total amount** to the InstaPay address shown above.\n\nWrite your **order number** in the transfer note so we can match your payment.\n\nWe prepare your order as soon as the transfer reaches us. Questions? [Contact us](/contact).',
  },
  // A slim message above the header (free shipping, a launch, a holiday closure…).
  announcement: {
    enabled: true,
    text: 'Delivery across Egypt · Pay by card, InstaPay or cash on delivery',
    link_label: '',
    link_url: '',
  },
  // Per-product text the admin adds on top of Sariee's: { "<sariee id>": { details, how_to_use, ingredients, badge } }.
  product_extras: {},
  // The last things changed in the admin, newest first: { items: [{ t, who, text }] }.
  activity: { items: [] },
  // Things that went wrong (failed checkouts, emails, errors), newest first: { items: [{ t, kind, title, details }] }. See lib/issues.js.
  issues: { items: [] },
  about: {
    eyebrow: 'Our Story',
    title: "Light doesn't have one color. Neither does your glow.",
    body: 'Auréalis began on a winter night beneath the aurora borealis — watching color move across the sky in a way no single pigment could hold. We wanted skincare and makeup that felt like that: alive, shifting, never flat.\n\nEvery formula is built around clean, skin-loving ingredients and a palette drawn directly from the northern lights — sage, azure, lavender, honey, and apricot glow, woven through everything we make.',
    image: '',
  },
  shop: {
    title: 'All Products',
    intro: '',
  },
  // Policy pages. Draft wording — the store owner should review and edit these
  // in /admin/content. Body supports the light formatting in lib/richtext.js.
  shipping: {
    title: 'Shipping Policy',
    intro: 'How your Auréalis order gets to you.',
    body: '## Where we deliver\nWe currently deliver within Egypt. You choose your governorate and city at checkout.\n\n## Delivery fees and times\nThe shipping fee for your order is calculated and shown at checkout before you place it. We will contact you on the mobile number you provide if we need to arrange delivery.\n\n## Payment\nYou can pay online by card, by InstaPay, or in cash when your order arrives (Cash on Delivery). Card payments are made on the secure page of our payment partner and we place your order once the payment is confirmed. If you choose Cash on Delivery, please have the amount ready for the courier.\n\n## Tracking and changes\nAfter you order you can see its status in your account. If you need to change your address or contact details, reach us as soon as possible through the [Contact page](/contact).',
  },
  refund: {
    title: 'Refund Policy',
    intro: 'Our promise if something isn’t right.',
    body: '## Our promise\nWe want you to love what you receive. If something isn’t right, get in touch and we will help.\n\n## If your order arrives damaged or incorrect\nContact us through the [Contact page](/contact) with your order number and a photo of the item, and we will arrange a replacement or refund.\n\n## How to request a refund\n- Contact us with your order number and the reason.\n- We will confirm whether the item is eligible and explain the next steps.\n- Approved refunds are returned using the same method the order was paid with, or as agreed with you.\n\n## Cancelling an order\nYou can ask us to cancel from your account page. Orders that have already shipped may not be cancellable.',
  },
  privacy: {
    title: 'Privacy Policy',
    intro: 'How we collect, use and protect your personal information.',
    body: '## Who we are\nAuréalis is an online beauty store. This policy explains what personal information we collect when you visit our website or place an order, and what we do with it. If you have any questions, reach us through the [Contact page](/contact).\n\n## What we collect\n- **Account details:** your name, email address and password (stored securely, never in plain text) when you create an account.\n- **Order details:** your name, mobile number, delivery address (governorate, city and street) and the items you order.\n- **Wishlist and reviews:** products you save and any reviews you write.\n- **Basic technical data:** a small session cookie that keeps your bag and login working, and standard server logs such as your browser type and IP address, used to keep the site secure.\n\n## How we use it\n- To process, deliver and support your orders.\n- To send you order confirmations and updates by email.\n- To run your account, wishlist and reviews.\n- To keep the website secure and working properly.\n\nWe do not sell your personal information.\n\n## Who we share it with\nWe only share what is needed to serve you:\n- **Our order and delivery partners**, who receive your name, phone number and address so your order can be prepared and delivered.\n- **Our payment partner**, if you pay by card, who receives your name, email, phone number, address and the order amount to process the payment.\n- **Service providers** that host our website, store our data and send our emails, under their own security and confidentiality obligations.\n- **Authorities**, if the law requires it.\n\n## Payments\nOrders are paid by card, InstaPay or Cash on Delivery. We never see or store your card or bank login details. If you pay by card, you enter your card details on the secure page of our payment partner, not on our site. If you pay by InstaPay, the transfer happens in your own banking app.\n\n## Cookies\nWe use only the cookies the site needs to work, such as keeping your bag and keeping you signed in. We do not use advertising cookies.\n\n## How long we keep it\nWe keep your account and order information for as long as your account is active and as long as needed to handle orders, returns and legal obligations. You can ask us to delete your account at any time.\n\n## Your choices\nYou can ask us to see, correct or delete the personal information we hold about you, or to stop sending you emails. Contact us through the [Contact page](/contact) and we will respond as soon as we can.\n\n## Children\nOur store is not intended for children under 16, and we do not knowingly collect their information.\n\n## Changes to this policy\nWe may update this policy from time to time. The latest version is always on this page.',
  },
  contact: {
    title: 'Contact Us',
    intro: 'Questions about an order, a product or anything else? We’d love to hear from you.',
    email: '',   // blank = use the footer email
    phone: '',   // blank = use the footer phone
    hours: '',
    address: '',
    extra: '',
  },
  footer: {
    tagline: 'Beauty inspired by the northern lights — radiant, ever-shifting glow.',
    email: '',
    phone: '',
    instagram: '',
    tiktok: '',
    copyright: '© Auréalis. All rights reserved.',
  },
};

function defaults(key) {
  return { ...(DEFAULTS[key] || {}) };
}

async function get(key) {
  const row = await db.get('SELECT value FROM site_content WHERE key = ?', [key]);
  let saved = {};
  if (row && row.value) {
    try { saved = JSON.parse(row.value); } catch (_) { saved = {}; }
  }
  return { ...defaults(key), ...saved };
}

// Fetch several keys at once -> { key: content }.
async function getMany(keys) {
  const out = {};
  for (const k of keys) out[k] = await get(k);
  return out;
}

async function set(key, patch = {}) {
  const current = await get(key);
  const value = { ...current, ...patch };
  const json = JSON.stringify(value);
  const exists = await db.get('SELECT key FROM site_content WHERE key = ?', [key]);
  if (exists) {
    await db.run('UPDATE site_content SET value = ? WHERE key = ?', [json, key]);
  } else {
    await db.run('INSERT INTO site_content (key, value) VALUES (?, ?)', [key, json]);
  }
  return value;
}

module.exports = ttl.wrap({ get, getMany, set, defaults, DEFAULTS }, 'content', ['get'], ['set']);
