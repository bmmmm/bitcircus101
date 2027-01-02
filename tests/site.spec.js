// @ts-check
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, expect } = require('@playwright/test');
const { buildEventsData, useEventsFixture } = require('./fixtures/events-data');
const { buildEventsArchive } = require('./global-setup');
// The past fixture entry globalSetup gave a page — a stub, since it is past.
const PAST_EVENT_ID = Object.values(buildEventsArchive().events).find((e) => e.uid === 'fixture-past-1').id;
const { buildHostileJobsData, useJobsFixture } = require('./fixtures/jobs-data');

// ─── Hit-area probe ──────────────────────────────────────────────────────────
//
// Several controls are deliberately small plain-text boxes, and the zone a
// finger has to land in is widened by a pseudo-element. A pseudo-element moves
// neither getBoundingClientRect() nor toBeVisible(), so geometry and visibility
// both answer the wrong question — only document.elementFromPoint reports what
// a tap actually reaches. One probe, two readings:
//
//   hitsAt()   — does a tap dx/dy off the box centre still land on the element?
//   hitBox()   — how many CSS pixels wide/tall is that zone?
//   hitBoxes() — the same, for every match, to sweep a whole page
const REACH_MAX = 80;

/**
 * What a screen reader would read out of an element: its text with every
 * aria-hidden subtree removed. toHaveText() does NOT do this — it sees the
 * hidden nodes' whitespace too, so a separator that swallows its own spaces
 * ("…2026läuft bis…") passes toHaveText and fails a human.
 */
async function spokenText(locator) {
    return locator.evaluate((el) => {
        const clone = el.cloneNode(true);
        clone.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
        return clone.textContent.replace(/\s+/g, ' ').trim();
    });
}


// This whole function is serialised into the page, so everything it uses has to
// live inside it — including the reach ceiling, which is why 80 appears as a
// literal and REACH_MAX only sizes the scroll margin on the Node side.
const PROBE = ([sel, dx, dy, measure, margin, all]) => {
    const one = (el) => {
        // elementFromPoint answers in viewport coordinates and returns null
        // outside them, so a probe point past the fold reads as "miss" no matter
        // what is really there. The box being on screen is not enough — the
        // points this probe is about to ask for have to be too, which is what
        // `margin` is. The scroll is conditional so that probing a sticky header
        // does not drag the page out from under the next reading.
        let b = el.getBoundingClientRect();
        if (!b.width || !b.height) return null;
        let cy = b.top + b.height / 2;
        if (cy - margin < 0 || cy + margin > window.innerHeight) {
            el.scrollIntoView({ block: 'center', behavior: 'instant' });
            b = el.getBoundingClientRect();
            cy = b.top + b.height / 2;
        }
        const cx = b.left + b.width / 2;
        const owns = (x, y) => {
            if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return false;
            const hit = document.elementFromPoint(x, y);
            return !!(hit && (hit === el || el.contains(hit)));
        };
        if (!measure) return owns(cx + dx, cy + dy);
        // An inline link wrapped across two lines has its centre in the gap
        // between them, where the parent answers. That is this probe's blind
        // spot, not an unreachable control — a sweep skips it, a single lookup
        // reports it, because there it means the caller aimed at the wrong thing.
        if (!owns(cx, cy)) return all ? null : { w: 0, h: 0 };
        // Walk outwards until the zone stops answering. The 80px cap is a
        // ceiling, not a target: how far a 300px-wide link reaches is not what
        // this measures.
        const reach = (ux, uy) => { let n = 0; while (n < 80 && owns(cx + ux * (n + 1), cy + uy * (n + 1))) n++; return n; };
        return { w: reach(-1, 0) + reach(1, 0) + 1, h: reach(0, -1) + reach(0, 1) + 1,
                 text: (el.textContent || '').trim().slice(0, 40) };
    };
    if (all) return [...document.querySelectorAll(sel)].map(one).filter(Boolean);
    const el = document.querySelector(sel);
    return el ? one(el) : null;
};

// ─── Focus sweep ─────────────────────────────────────────────────────────────
//
// Every tab stop on a page, focused in turn, has to (a) be something a sighted
// keyboard user can see and (b) show where the focus is. A real Tab walk costs
// two round trips per stop and has no upper bound on /events with live data, so
// the walk happens inside the page: focus() each candidate, read what the
// browser painted. Serialised like PROBE — everything it uses lives inside.
//
// A stop is "marked" when focus changed its background or colour (the site's
// reverse-video idiom), or when it draws an outline that reaches 3:1 against
// the background behind it and is not clipped away by an overflow ancestor or
// the viewport (3 of 4 sides is the floor: a nav link at the top edge keeps
// three). It is "visible" when checkVisibility says so with opacity counted in —
// a faded-out button is an invisible tab stop even though it is "rendered".
// Caller presses one real Tab first, so Chromium applies :focus-visible to
// scripted focus, and kills transitions, so opacity reads its final value.
const FOCUS_SWEEP = () => {
    const parse = (s) => {
        const m = /rgba?\(([^)]+)\)/.exec(s || '');
        if (!m) return null;
        const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
    };
    const lum = (c) => {
        const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    };
    const contrast = (a, b) => { const la = lum(a), lb = lum(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
    // What the ring is drawn over, read where the ring actually is: the
    // midpoint of each side, through every layer hit-tested there, not just
    // the element's ancestors: a button over a photo has the photo behind its
    // ring, not the container. Pseudo-elements and pointer-events:none layers
    // are invisible to elementsFromPoint, so what lies below them is what
    // gets measured. Translucent layers are composited down to
    // the first opaque one. A photo or a background image has no single
    // colour to measure against: that side counts as failed. One measured
    // side may fail — a nav link's ring crosses into the green marker of its
    // neighbour — and sides off-screen are the clip rule's business, below.
    const behindRing = (el, ring) => {
        const pts = [
            [ring.left + 1, (ring.top + ring.bottom) / 2], [ring.right - 1, (ring.top + ring.bottom) / 2],
            [(ring.left + ring.right) / 2, ring.top + 1], [(ring.left + ring.right) / 2, ring.bottom - 1],
        ].filter(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight);
        return pts.map(([x, y]) => {
            const layers = [];
            for (const n of document.elementsFromPoint(x, y)) {
                if (n === el || el.contains(n)) continue;
                const cs = getComputedStyle(n);
                if (/^(IMG|VIDEO|CANVAS|IFRAME|PICTURE)$/.test(n.tagName) || cs.backgroundImage !== 'none') return { image: label(n) };
                const c = parse(cs.backgroundColor);
                if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
            }
            // Below the last layer is the canvas, which takes the body's
            // background when the root has none (CSS propagation) — the
            // computed style of <html> still reads transparent then.
            const canvas = [document.documentElement, document.body].map((n) => parse(getComputedStyle(n).backgroundColor)).find((x) => x && x.a > 0);
            let c = canvas ? { r: canvas.r, g: canvas.g, b: canvas.b } : { r: 255, g: 255, b: 255 };
            for (const l of layers.reverse()) c = { r: l.r * l.a + c.r * (1 - l.a), g: l.g * l.a + c.g * (1 - l.a), b: l.b * l.a + c.b * (1 - l.a) };
            return { colour: c };
        });
    };
    const clipRects = (el) => {
        const rects = [{ left: 0, top: 0, right: innerWidth, bottom: innerHeight }];
        for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
            const cs = getComputedStyle(n);
            if (/hidden|clip|scroll|auto/.test(cs.overflowX + ' ' + cs.overflowY)) rects.push(n.getBoundingClientRect());
        }
        return rects;
    };
    const label = (el) => (el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
        (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).join('.') : '')).slice(0, 90);
    const candidates = [...document.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]')]
        .filter((el) => el.tabIndex >= 0 && !el.disabled);
    const bad = [];
    let stops = 0;
    for (const el of candidates) {
        // The baseline is the unfocused look: the caller's Tab left the focus
        // on the first stop, and each pass leaves it on the last one.
        if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
        const s0 = getComputedStyle(el);
        const bg0 = s0.backgroundColor, c0 = s0.color;
        el.focus();
        if (document.activeElement !== el) continue; // not rendered: hidden, closed details, display:none
        // focus() scrolls "nearest": a stop just below the fold lands flush on
        // the viewport edge and its ring loses a side to whatever the previous
        // stop left behind. Centre it; a scroller it cannot leave still clips.
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        stops++;
        const who = label(el);
        const cs = getComputedStyle(el);
        if (!el.matches(':focus-visible')) { bad.push(who + ': focus is not :focus-visible'); continue; }
        if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) { bad.push(who + ': invisible tab stop'); continue; }
        // The first line box, not the bounding box: an inline link wrapped
        // over two lines has its bounding-box centre on neither line (CI's
        // fonts wrap /lite/ links that local fonts do not), and that point
        // hits whatever link sits there instead.
        const r = el.getClientRects()[0] || el.getBoundingClientRect();
        const v = { left: Math.max(r.left, 0), top: Math.max(r.top, 0), right: Math.min(r.right, innerWidth), bottom: Math.min(r.bottom, innerHeight) };
        if (v.right <= v.left || v.bottom <= v.top) { bad.push(who + ': focused but off-screen'); continue; }
        const hit = document.elementFromPoint((v.left + v.right) / 2, (v.top + v.bottom) / 2);
        if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) { bad.push(who + ': covered by ' + (hit ? label(hit) : 'nothing')); continue; }
        if (cs.backgroundColor !== bg0 || cs.color !== c0) continue; // reverse video marks it
        const ow = parseFloat(cs.outlineWidth) || 0;
        if (cs.outlineStyle === 'none' || ow < 1) { bad.push(who + ': no outline and no colour change'); continue; }
        const off = parseFloat(cs.outlineOffset) || 0;
        const ring = { left: r.left - off - ow, top: r.top - off - ow, right: r.right + off + ow, bottom: r.bottom + off + ow };
        const oc = parse(cs.outlineColor);
        const behind = behindRing(el, ring);
        const ratios = behind.map((b) => (oc && b.colour ? contrast(oc, b.colour) : 0)).sort((a, b) => b - a);
        const ratio = ratios.length ? ratios[Math.max(1, ratios.length - 1) - 1] : 0;
        if (ratio < 3) {
            const image = behind.find((b) => b.image);
            bad.push(who + (image ? ': ring drawn over an image (' + image.image + ')' : ': ring ' + ratio.toFixed(2) + ':1 against its background'));
            continue;
        }
        const clips = clipRects(el);
        const sides = [
            clips.every((c) => ring.left >= c.left),
            clips.every((c) => ring.top >= c.top),
            clips.every((c) => ring.right <= c.right),
            clips.every((c) => ring.bottom <= c.bottom),
        ].filter(Boolean).length;
        if (sides < 3) bad.push(who + ': ring clipped to ' + sides + ' of 4 sides');
    }
    return { stops, bad };
};

const hitsAt = (page, sel, dx, dy) =>
    page.evaluate(PROBE, [sel, dx, dy, false, Math.max(Math.abs(dx), Math.abs(dy)) + 2, false]);
const hitBox = (page, sel) => page.evaluate(PROBE, [sel, 0, 0, true, REACH_MAX, false]);
const hitBoxes = (page, sel) => page.evaluate(PROBE, [sel, 0, 0, true, REACH_MAX, true]);

/**
 * Assert a control's tap zone against the WCAG 2.2 target-size floor.
 * Pass the numbers the CSS actually reaches, not aspirations — where a zone
 * cannot grow to 44px without a visible layout change, the comment at the CSS
 * rule says so and the number here matches it.
 */
async function expectHitZones(page, zones) {
    for (const [sel, minW, minH] of zones) {
        const z = await hitBox(page, sel);
        expect(z, `${sel}: no element, or its own centre is not reachable`).not.toEqual({ w: 0, h: 0 });
        expect(z.w, `${sel} tap zone width`).toBeGreaterThanOrEqual(minW);
        expect(z.h, `${sel} tap zone height`).toBeGreaterThanOrEqual(minH);
    }
}

// ─── Home Page ───────────────────────────────────────────────────────────────

test.describe('Home page', () => {
    test('loads with title, heading and ASCII art', async ({ page }) => {
        await page.goto('/');
        await expect(page).toHaveTitle(/bitcircus101/);
        await expect(page.locator('h1')).toContainText('bitcircus101');
        await expect(page.locator('.ascii-art')).toBeVisible();

        // The only way into /ascii/ — the page is noindex and out of the nav, so
        // if this link goes, the playground is reachable by typed URL only.
        const egg = page.locator('.ascii-art-link');
        await expect(egg).toHaveAttribute('href', 'ascii/');
        await expect(egg).toHaveText('▚');
        // It must stay OUTSIDE the art's role="img" wrapper: everything inside
        // one is hidden from assistive tech, which would make this link exist
        // for sighted mouse users only.
        expect(await egg.evaluate((el) => !!el.closest('[role="img"]')),
            'the playground link is buried inside role="img"').toBe(false);
        await expectHitZones(page, [['.ascii-art-link', 44, 44]]);
    });

    test('the next-events teaser lists what happens at bitcircus101, not the friends\' calendars', async ({ page }) => {
        await useEventsFixture(page);
        await page.goto('/');
        const list = page.locator('#next-events-list');
        await expect(list.locator('.event-preview')).toHaveCount(3);
        // +9d is Datenburg (a friend): skipped for the home source's +12d card
        await expect(list).not.toContainText('Datenburg');
        await expect(list).toContainText('Spieleabend mit Toys');
        await expect(list.locator('.event-preview__source')).toHaveText(['Look at my toys!']);
    });

    test('shows support and contact CTAs', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('#support')).toBeVisible();
        await expect(page.locator('#support a[href="support.html"]')).toBeVisible();
        await expect(page.locator('#raum a[href="raum-nutzen.html"]')).toBeVisible();
        await expect(page.locator('#contact a[href^="mailto:"]')).toBeVisible();
    });

    test('carousel works and map loads on click', async ({ page }) => {
        // Fake timers: the auto-rotate (5 s) and its reset (8 s) run only when
        // the test says so, so "it did not turn" is a statement, not a race.
        await page.clock.install();
        await page.goto('/');
        await expect(page.locator('.carousel-container')).toBeVisible();
        await expect(page.locator('.carousel-item.active img')).toBeVisible();

        // Carousel navigation
        const activeDot = () => page.locator('.dot.active').getAttribute('aria-label');
        const activeDotBefore = await activeDot();
        await page.locator('.carousel-button.next').click();
        // Wait for the actual state change, not a fixed sleep — race-free on slow CI.
        await expect.poll(activeDot).not.toBe(activeDotBefore);

        // Keyboard: the region holds still while the focus is inside it (a
        // slide must not change under a focused dot), the arrow keys step it,
        // a focused dot follows the slide, and a hover hold survives the focus
        // leaving — the rotation resumes only when nothing holds it.
        const prev = page.locator('.carousel-button.prev');
        // The click above focused "next" as well (Chromium does, on click
        // and on tap): that is not a keyboard hold — the strip resumes after
        // its usual 8 s reset.
        await page.mouse.move(0, 0);
        const clicked = await activeDot();
        await page.clock.runFor(15_000);
        expect(await activeDot(), 'a pointer click froze the strip').not.toBe(clicked);
        // From here the keyboard. One real key press first: Chromium applies
        // :focus-visible to the scripted focus() calls below only after a
        // keyboard event, and the hold reads exactly that.
        await page.keyboard.press('Tab');
        await prev.focus();
        const held = await activeDot();
        // Checked every 5 s, not once after 15: three slides make three
        // unwanted steps a full cycle, which a single read would miss.
        for (let i = 0; i < 3; i++) {
            await page.clock.runFor(5_000);
            expect(await activeDot(), 'the carousel turned under the keyboard focus').toBe(held);
        }
        await page.keyboard.press('ArrowRight');
        expect(await activeDot()).not.toBe(held);
        await page.keyboard.press('ArrowLeft');
        expect(await activeDot()).toBe(held);
        // Whichever dot is active now (the phase above is not pinned): after
        // a step the newly active dot is the focused one.
        await page.locator('.dot.active').focus();
        const dotBefore = await activeDot();
        await page.keyboard.press('ArrowRight');
        expect(await activeDot()).not.toBe(dotBefore);
        await expect(page.locator('.dot.active')).toBeFocused();
        // A modified arrow is someone else's shortcut (Alt+Left is "back"): it
        // passes through. Dispatched rather than pressed — a real Alt+Left
        // would navigate the test away.
        for (const mod of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
            const before = await activeDot();
            const swallowed = await page.locator('.dot.active').evaluate((el, m) =>
                !el.dispatchEvent(new KeyboardEvent('keydown',
                    { key: 'ArrowRight', bubbles: true, cancelable: true, [m]: true })), mod);
            expect(swallowed, `${mod}+ArrowRight was swallowed`).toBe(false);
            expect(await activeDot(), `${mod}+ArrowRight stepped the slide`).toBe(before);
        }
        // Pause and play by keyboard: play does not override the focus hold —
        // the focus is still inside, so the strip still holds.
        await page.locator('.carousel-toggle').focus();
        await page.keyboard.press('Enter');
        await page.keyboard.press('Enter');
        const played = await activeDot();
        await page.clock.runFor(6_000);
        expect(await activeDot(), 'play by keyboard overrode the focus hold').toBe(played);
        await page.locator('.carousel').hover({ position: { x: 20, y: 20 } });
        await page.locator('.carousel-button.next').focus();
        // Leave by keyboard without scrolling: a locator focus() scrolls the
        // map button into view, the strip slides out from under the pointer,
        // and Chromium's deferred hover update fires a mouseleave — the hold
        // would then be lost by the test, not by the code.
        await page.evaluate(() => document.getElementById('show-map-btn').focus({ preventScroll: true }));
        const hovered = await activeDot();
        await page.clock.runFor(6_000);
        expect(await activeDot(), 'the focus leaving overrode the hover hold').toBe(hovered);
        await page.mouse.move(0, 0);
        await page.clock.runFor(6_000);
        expect(await activeDot(), 'the rotation did not resume after the hover left').not.toBe(hovered);

        // The controls are 17-26px boxes on purpose; what has to clear the WCAG
        // 2.2 target-size floor is the zone a finger gets, widened by CSS.
        // The dots stop at 27px wide because they sit 10px apart — see the CSS.
        await expectHitZones(page, [
            ['.carousel-button.prev', 44, 44],
            ['.carousel-button.next', 44, 44],
            ['.carousel-toggle',      44, 44],
            ['.dot',                  24, 44],
        ]);

        // Map — the toggle's visible text says the state, so it carries no
        // aria-expanded as well: a screen reader would say it twice.
        const mapBtn = page.locator('#show-map-btn');
        await expect(mapBtn).toHaveText('[ karte laden ]');
        await mapBtn.click();
        await expect(page.locator('#osm-map-container')).toBeVisible();
        await expect(mapBtn).toHaveText('[ karte schließen ]');
        await expect(mapBtn).not.toHaveAttribute('aria-expanded');
        const frame = page.locator('#osm-map');
        expect(await frame.getAttribute('src')).toContain('openstreetmap.org');
        // The embed needs allow-scripts and allow-same-origin to draw tiles at
        // all; the sandbox earns its keep through what it withholds — top-level
        // navigation, popups, forms, modals, downloads. Pinned here because the
        // attribute is one careless edit away from being dropped, and nothing
        // visible breaks when it is. (That tiles still render under it was
        // measured against the live OSM host; CI stays offline on purpose.)
        expect(await frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
        expect(await frame.getAttribute('referrerpolicy')).toBe('no-referrer');
        // The colour-in on hover has a keyboard twin: Tab from the toggle
        // lands in the frame, and that focus colours the map in as well. The
        // pointer is parked first, so a hover cannot pass this for the focus.
        await page.mouse.move(0, 0);
        await mapBtn.focus();
        await page.keyboard.press('Tab');
        await expect(frame).toBeFocused();
        expect(await frame.evaluate((el) => getComputedStyle(el).filter),
            'focus on the map does not colour it in').toBe('grayscale(0)');
        await page.keyboard.press('Shift+Tab');
        await expect(mapBtn).toBeFocused();
        expect(await frame.evaluate((el) => getComputedStyle(el).filter),
            'the map stays coloured after the focus left it').toBe('grayscale(1)');

        await expect(page.locator('#freundinnen')).toBeVisible();
        await expect(page.locator('#logo-slider-heading')).toContainText('Freund*innen');
        await page.locator('#freundinnen').scrollIntoViewIfNeeded();
        const firstLogo = page.locator('#freundinnen .logo-slider__item img.logo-slider__img').first();
        await expect(firstLogo).toBeVisible();
        await expect(firstLogo).toHaveAttribute('src', /images\/logo-slider\//);

        // The hover reveal (colour in) has a keyboard twin: the focus ring
        // alone would sit on a grey logo.
        await page.locator('#freundinnen .logo-slider__item a.logo-slider__link').first().focus();
        await expect.poll(() => firstLogo.evaluate((el) => getComputedStyle(el).filter),
            { message: 'focus on the logo link does not reveal the logo' }).toBe('grayscale(0)');
    });
});

// ─── SEO & Meta ──────────────────────────────────────────────────────────────

test.describe('SEO meta tags', () => {
    test('home page has all required meta tags and structured data', async ({ page }) => {
        await page.goto('/');

        // Description
        const desc = await page.locator('meta[name="description"]').getAttribute('content');
        expect(desc).toBeTruthy();
        expect(desc.length).toBeGreaterThan(50);

        // Canonical
        const canonical = await page.locator('link[rel="canonical"]').getAttribute('href');
        expect(canonical).toContain('bitcircus101.de');

        // Open Graph
        const ogTitle = await page.locator('meta[property="og:title"]').getAttribute('content');
        expect(ogTitle).toContain('bitcircus101');

        // JSON-LD
        const jsonLd = await page.locator('script[type="application/ld+json"]').textContent();
        expect(jsonLd).toBeTruthy();
        const data = JSON.parse(jsonLd);
        expect(data['@type']).toBeTruthy();
        expect(data.name).toContain('bitcircus101');

        // Theme color
        const themeColor = await page.locator('meta[name="theme-color"]').getAttribute('content');
        expect(themeColor).toBeTruthy();
    });

    test('subpages have meta descriptions', async ({ page }) => {
        // Events
        await page.goto('/events.html');
        expect(await page.locator('meta[name="description"]').getAttribute('content')).toBeTruthy();

        // Donations
        await page.goto('/support.html');
        expect(await page.locator('meta[name="description"]').getAttribute('content')).toBeTruthy();

        // Pinnwand
        await page.goto('/pinnwand.html');
        expect(await page.locator('meta[name="description"]').getAttribute('content')).toBeTruthy();

        // Raum nutzen
        await page.goto('/raum-nutzen.html');
        expect(await page.locator('meta[name="description"]').getAttribute('content')).toBeTruthy();
    });
});

// ─── Privacy ─────────────────────────────────────────────────────────────────

test.describe('Privacy – no external font loading', () => {
    test('no Google Fonts loaded via HTML or network', async ({ page }) => {
        const requests = [];
        page.on('request', (req) => requests.push(req.url()));
        await page.goto('/');
        await page.waitForLoadState('networkidle');

        // No link tags
        expect(await page.locator('link[href*="fonts.googleapis.com"]').count()).toBe(0);

        // No preconnect
        expect(await page.locator('link[rel="preconnect"][href*="google"]').count()).toBe(0);

        // No network requests
        const googleFontRequests = requests.filter(
            (url) => url.includes('fonts.googleapis.com') || url.includes('fonts.gstatic.com')
        );
        expect(googleFontRequests).toHaveLength(0);
    });
});

// ─── Navigation ──────────────────────────────────────────────────────────────

test.describe('Navigation', () => {
    // The whole utility cluster, in DOM order.
    const UTILS = [
        'nav a[href="rss.html"]',
        'nav a[href="lite/"]',
        'nav a[href="kiosk/"]',
        '#theme-toggle',
    ];

    test('desktop nav links are inside the viewport and work', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto('/');
        // toBeInViewport, not toBeVisible: an element parked at x=1520 in a
        // 1280px window is "visible" to Playwright and unreachable to a person.
        for (const sel of ['nav a[href="events.html"]', 'nav a[href="support.html"]',
                           'nav a[href="pinnwand.html"]',
                           'nav a[href="raum-nutzen.html"]', ...UTILS]) {
            await expect(page.locator(sel), sel).toBeInViewport();
        }

        await page.locator('nav a[href="events.html"]').click();
        await expect(page).toHaveURL(/events\.html/);
    });

    test('wasd moves a cursor across the page, Enter follows it, the mode fades', async ({ page }) => {
        // 1280×800 in both projects: the desktop nav row, whose order brand →
        // termine → wir → raum is set by the flex row, not by font metrics.
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.clock.install();
        await useEventsFixture(page);         // the toolbar is the collision: checkbox and search field
        await page.goto('/events.html');
        await expect(page.locator('#events-search')).toBeVisible();
        // Paused from here: the idle timeout runs only when the test says so
        // (install() alone lets the fake time flow at real speed).
        await page.clock.pauseAt(Date.now() + 1_000);
        const html = page.locator('html');
        // Touch only (mobile-chrome: Pixel 5 reports no hover): no keys to
        // press, so no mode and no footer line promising one.
        if (!(await page.evaluate(() => matchMedia('(any-hover: hover)').matches))) {
            await expect(page.locator('.footer__keys')).toBeHidden();
            await page.keyboard.press('s');
            await expect(html).not.toHaveAttribute('data-spatnav');
            return;
        }
        const focused = () => page.evaluate(() => {
            const el = document.activeElement, r = el.getBoundingClientRect();
            // The ▶ beside the focus (null while hidden) — ◀ on the right or
            // ▲ below where the left has no room: how far off the focus's
            // centre line, how far outside its box, which other control it sits on.
            const c = document.querySelector('.spatnav-cursor');
            let glyph = null;
            if (c && !c.hidden) {
                const g = c.getBoundingClientRect();
                const hit = (t) => t.width && t.left < g.right && t.right > g.left && t.top < g.bottom && t.bottom > g.top;
                const covers = [...document.querySelectorAll('a[href], button, summary')]
                    .filter((o) => o !== el && !o.contains(el) && !el.contains(o) && o.checkVisibility())
                    .filter((o) => hit(o.getBoundingClientRect()))
                    .map((o) => o.textContent.trim().slice(0, 30));
                const below = c.textContent === '▲';
                glyph = { off: below ? Math.abs((g.left + g.right) / 2 - (r.left + r.right) / 2)
                                     : Math.abs((g.top + g.bottom) / 2 - (r.top + r.bottom) / 2),
                          gap: below ? g.top - r.bottom : g.right <= r.left ? r.left - g.right : g.left - r.right,
                          covers, pinned: c.classList.contains('spatnav-cursor--pinned') };
            }
            return { id: el.id, href: el.getAttribute('href'), top: r.top + scrollY, bottom: r.bottom + scrollY,
                     nav: !!el.closest('nav'), footer: !!el.closest('footer'),
                     scrollTop: el.classList.contains('scroll-top'), glyph };
        });
        const beside = (f, what) => {
            expect(f.glyph, `${what}: no ▶ beside the focus`).not.toBeNull();
            expect(f.glyph.off, `${what}: the ▶ is off the focus's centre line`).toBeLessThanOrEqual(2);
            expect(f.glyph.gap, `${what}: the ▶ touches the focus`).toBeGreaterThanOrEqual(2);
            expect(f.glyph.gap, `${what}: the ▶ is far from the focus`).toBeLessThanOrEqual(14);
            expect(f.glyph.covers, `${what}: the ▶ covers another control`).toEqual([]);
        };

        // Nothing focused: the first key only shows the cursor — on the brand.
        await page.keyboard.press('s');
        await expect(html).toHaveAttribute('data-spatnav', '');
        await expect(page.locator('nav .nav__brand')).toBeFocused();
        await expect(page.locator('.footer__mode')).toBeVisible();
        const onBrand = await focused();
        beside(onBrand, 'brand');
        expect(onBrand.glyph.pinned, 'the ▶ beside the sticky brand is not fixed').toBe(true);
        // The marker is the accent ring, not the ink ring of a Tab stop.
        const [ring, accent] = await page.evaluate(() => {
            const probe = document.createElement('i');
            probe.style.color = 'var(--accent)';
            document.body.append(probe);
            const out = [getComputedStyle(document.activeElement).outlineColor, getComputedStyle(probe).color];
            probe.remove();
            return out;
        });
        expect(ring, 'the mode ring is the accent').toBe(accent);

        // d walks the nav row.
        // The nav links sit edge to edge: no room beside them, the glyph goes below.
        await page.keyboard.press('d');
        await expect(page.locator('nav a[href="events.html"]')).toBeFocused();
        beside(await focused(), 'nav /termine');
        await page.keyboard.press('d');
        await expect(page.locator('nav a[href="index.html#about"]')).toBeFocused();
        beside(await focused(), 'nav /wir');
        expect(await page.locator('.spatnav-cursor').textContent(), 'between nav links the glyph is not below').toBe('▲');
        // s walks the whole page down into the footer and w all the way back up
        // into the header, every key a step that way. On the way: the closed
        // months (a closed <details> keeps boxes Chromium will not focus) and
        // the sticky header, in document space always just above the screen.
        // The fixed scroll-top never shows here — the paused clock freezes the
        // rAF that fades it in; the phone walk at the end meets it. Directions,
        // not targets — the list is fixture-shaped.
        const walk = async (key, arrived, onward, settle = async () => {}) => {
            let prev = await focused();
            for (let i = 1; !arrived(prev); i++) {
                expect(i, `${key} never arrived`).toBeLessThan(120);
                await page.keyboard.press(key);
                await settle();
                const now = await focused();
                expect(onward(prev, now), `${key} #${i} stood still or turned`).toBe(true);
                beside(now, `${key} #${i}`);
                prev = now;
            }
        };
        await walk('s', (f) => f.footer, (p, n) => n.top >= p.bottom - 1);
        // Content loading in above the focus moves it down the document: the
        // ▶ follows instead of staying where the focus was.
        await page.evaluate(() => {
            const shift = document.createElement('div');
            shift.id = 'spat-shift';
            shift.style.height = '120px';
            document.querySelector('main').prepend(shift);
        });
        await expect.poll(async () => {
            const g = (await focused()).glyph;
            return !!g && g.off <= 2 && g.gap >= 2 && g.gap <= 14;
        }, { message: 'the ▶ stayed behind a layout shift' }).toBe(true);
        await page.evaluate(() => document.getElementById('spat-shift').remove());
        // A ▶ that scrolls with the page passes under the sticky header, as its
        // focus does — scrolled during the mode, it must not float over the nav.
        const [under, header] = await page.evaluate(() => [
            getComputedStyle(document.querySelector('.spatnav-cursor')).zIndex,
            getComputedStyle(document.querySelector('header')).zIndex].map(Number));
        expect(under, 'the scrolling ▶ paints over the sticky header').toBeLessThan(header);
        await walk('w', (f) => f.nav, (p, n) => n.bottom <= p.top + 1);
        const left = await page.evaluate(() => [...document.querySelectorAll('main a[href], main button')]
            .filter((el) => el.checkVisibility() && el.getBoundingClientRect().bottom <= 0).length);
        expect(left, 'w entered the header with content still above the screen').toBe(0);
        // The search field is no target: a cursor that landed in it would type
        // every further key. From the checkbox above it, d is where it would.
        await page.locator('#events-src-datenburg').focus();
        for (const k of ['d', 's', 'w', 'a']) {
            await page.keyboard.press(k);
            await expect(page.locator('#events-search'), `${k} landed in the search field`).not.toBeFocused();
        }
        await expect(page.locator('#events-search')).toHaveValue('');

        // Idle: the mode ends, the focus stays where it was.
        const held = await focused();
        await page.clock.runFor(5_000);
        await expect(html).not.toHaveAttribute('data-spatnav');
        await expect(page.locator('.footer__mode')).toBeHidden();
        const after = await focused();
        expect(after.glyph, 'the ▶ outlived the mode').toBeNull();
        expect({ ...after, glyph: held.glyph }).toEqual(held);
        // The end of a row: nothing lies within 45° to the right, so d stays put
        // instead of jumping to the footer far below. Escape ends the mode too.
        await page.locator('#theme-toggle').focus();
        await page.keyboard.press('d');
        await expect(html).toHaveAttribute('data-spatnav', '');
        await expect(page.locator('#theme-toggle')).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(html).not.toHaveAttribute('data-spatnav');
        // Even where a component keeps the key to itself: the open funding
        // popover stops its Escape from bubbling.
        await page.locator('.footer__funding-bar').focus();
        await page.keyboard.press('d');                  // nothing to its right: the mode is on, the cursor stays
        await page.keyboard.press('Enter');
        await expect(page.locator('.footer__funding-info')).toHaveClass(/\bactive\b/);
        await expect(html).toHaveAttribute('data-spatnav', '');
        await page.keyboard.press('Escape');
        await expect(page.locator('.footer__funding-info')).not.toHaveClass(/\bactive\b/);
        await expect(html, 'Escape in the popover kept the mode').not.toHaveAttribute('data-spatnav');

        // Typing is typing: the search field keeps every letter.
        await page.locator('#events-search').focus();
        await page.keyboard.type('wasd');
        await expect(page.locator('#events-search')).toHaveValue('wasd');
        await expect(html).not.toHaveAttribute('data-spatnav');
        // A modified key is someone else's shortcut (Ctrl+S, Cmd+W), a held one
        // would race through the page, a composing one belongs to the IME: each
        // passes through. Dispatched, not pressed — a real Cmd+W closes the tab.
        for (const flag of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey', 'repeat', 'isComposing']) {
            const swallowed = await page.evaluate((f) => !document.body.dispatchEvent(
                new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true, [f]: true })), flag);
            expect(swallowed, `${flag} s was swallowed`).toBe(false);
        }
        // A key another handler already took is theirs.
        await page.evaluate(() => {
            document.body.addEventListener('keydown', (e) => e.preventDefault(), { once: true });
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }));
        });
        await expect(html).not.toHaveAttribute('data-spatnav');

        // After the skip link the focus sits on <main> (tabindex -1, no stop):
        // the cursor appears inside it, not back up on the brand.
        await page.locator('.skip-link').focus();
        await page.keyboard.press('Enter');
        await expect(page.locator('#main-content')).toBeFocused();
        await page.keyboard.press('s');
        expect(await page.evaluate(() => !!document.activeElement.closest('main')), 's undid the skip link').toBe(true);
        await page.keyboard.press('Escape');

        // Deep in the page with nothing focused, the cursor appears on the
        // brand in the sticky header — and the page stays where it is.
        const y = await page.evaluate(() => { document.activeElement.blur(); scrollTo(0, 400); return scrollY; });
        expect(y, 'the page is too short to scroll').toBeGreaterThan(0);
        await page.keyboard.press('s');
        await expect(page.locator('nav .nav__brand')).toBeFocused();
        expect(await page.evaluate(() => scrollY), 'focusing the header scrolled the page').toBe(y);
        // The ▶ stays beside the sticky brand while the page moves under it,
        // and follows a Tab taken during the mode.
        await page.evaluate(() => scrollBy(0, 100));
        beside(await focused(), 'brand, scrolled');
        await page.keyboard.press('Tab');
        beside(await focused(), 'after Tab');
        await page.keyboard.press('Escape');

        // A row staged below the page, so no fixture decides the geometry:
        // sideways, the own row beats a link diagonally closer on the line below,
        // and an invisible button (the faded scroll-top's case) is no stop —
        // focus() refuses it and the cursor would stick.
        await page.evaluate(() => {
            const stage = document.createElement('div');
            stage.style.cssText = `position:absolute; left:0; top:${document.documentElement.scrollHeight + 200}px; width:800px; height:60px`;
            const put = (id, x, y, extra = '') => {
                const b = document.createElement('button');
                b.id = id;
                b.style.cssText = `position:absolute; left:${x}px; top:${y}px; width:40px; height:20px; ${extra}`;
                stage.append(b);
            };
            put('spat-from', 600, 0);
            put('spat-hidden', 520, 0, 'visibility:hidden');  // level, nearest — invisible
            put('spat-diag', 530, 25);                         // closer, but the line below
            put('spat-row', 300, 0);                           // level, farther — the answer
            document.body.append(stage);
        });
        await page.locator('#spat-from').focus();
        await page.keyboard.press('a');
        await expect(page.locator('#spat-row'), 'a left the row or stuck').toBeFocused();
        await page.keyboard.press('Escape');

        // The off switch (WCAG 2.1.4) in the footer line: pressed while on;
        // off, s is neither the mode nor swallowed, and it stays off across a
        // reload. Dispatched like the modifier checks above, to see the default.
        const toggle = page.locator('.footer__keys-toggle');
        await expect(page.locator('.footer__keys')).toBeVisible();
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(await page.evaluate(() => localStorage.getItem('bc.wasd'))).toBe('off');
        const sPasses = () => page.evaluate(() => document.body.dispatchEvent(
            new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true })));
        expect(await sPasses(), 's was swallowed while off').toBe(true);
        await expect(html).not.toHaveAttribute('data-spatnav');
        await page.reload();
        await expect(toggle, 'the switch forgot "off" on reload').toHaveAttribute('aria-pressed', 'false');
        expect(await sPasses(), 's was swallowed after the reload').toBe(true);
        await expect(html).not.toHaveAttribute('data-spatnav');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');

        // Between pages: the cursor onto a nav entry, Enter follows it.
        await page.locator('nav a[href="index.html#about"]').focus();
        await page.keyboard.press('d');
        await expect(page.locator('nav a[href="raum-nutzen.html"]')).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(/raum-nutzen\.html/);

        // The fixed scroll-top, live: with the clock running its rAF fades it
        // in, and on a phone it sits over the content s walks through. It
        // ranks last, so s never parks on it on the way to the footer. Each
        // step waits two frames: the scroll the step caused has to reach the
        // button before the next s, or the walk outruns it.
        await page.clock.resume();
        await page.setViewportSize({ width: 400, height: 800 });
        await page.goto('/index.html');
        await page.keyboard.press('s');
        await expect(page.locator('nav .nav__brand')).toBeFocused();
        await walk('s', (f) => f.footer, (p, n) => {
            expect(n.scrollTop, 's parked on the scroll-top').toBe(false);
            return n.top >= p.bottom - 1;
        },
            () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))));
        await expect(page.locator('.scroll-top.visible'), 'the walk never met the scroll-top').toHaveCount(1);
    });

    test('mobile menu toggles, closes after a pick, and the anchor clears the header', async ({ page }) => {
        await page.setViewportSize({ width: 400, height: 800 });
        // /index.html, not / — from "/" the href "index.html#about" is a path
        // change and the browser reloads, which closes the menu on its own and
        // would make the assertion below pass with or without the handler.
        // Only from /index.html is the click a pure hash change.
        await page.goto('/index.html');
        const toggle = page.locator('#menu-toggle');
        const links = page.locator('nav ul.nav__links');
        // toBeInViewport for the two states where "reachable" is the claim —
        // a toggle or an opened menu parked off-screen is "visible" to
        // Playwright and useless to a person. The closed states stay
        // not.toBeVisible(): there the claim is display:none, not position.
        await expect(toggle).toBeInViewport();
        await expect(links).not.toBeVisible();
        await toggle.click();
        await expect(links).toBeInViewport();
        await toggle.click();
        await expect(links).not.toBeVisible();

        // Picking an entry must close the menu. "/wir" is a same-page hash link,
        // so nothing reloads — leave the menu open and it stays parked over the
        // section it just jumped to, which reads as a dead tap.
        await toggle.click();
        await expect(links).toBeInViewport();
        await page.locator('nav ul.nav__links a[href="index.html#about"]').click();
        await expect(links).not.toBeVisible();
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');

        // ...and the section has to land clear of the sticky header. At this
        // width the condensed header wraps to two rows (~80px) while
        // scroll-padding-top was sized for one, so the heading used to arrive
        // 14px underneath it. Measure only once the smooth scroll has come to
        // rest: mid-flight the section is still far below and every clearance
        // check would pass, which is no check at all.
        await expect.poll(async () => {
            const a = await page.evaluate(() => Math.round(window.scrollY));
            await page.waitForTimeout(120);
            const b = await page.evaluate(() => Math.round(window.scrollY));
            return a === b && b > 0;
        }, { message: 'page never settled after the anchor jump' }).toBe(true);

        const clearance = await page.evaluate(() => {
            const header = document.querySelector('header').getBoundingClientRect().bottom;
            const about = document.querySelector('#about').getBoundingClientRect().top;
            return Math.round(about - header);
        });
        expect(clearance, '#about must not sit under the sticky header').toBeGreaterThanOrEqual(0);
    });

    test('the utility cluster stays hittable at every width and font size', async ({ page, browserName }) => {
        // Regression: the cluster (lite · RSS · kiosk · invert) used to be pushed
        // off-screen between ~700-1155px. It now shows inline on desktop and
        // drops to its own always-visible row in the condensed layout.
        await page.goto('/');
        for (const width of [1280, 1100, 900, 700, 400]) {
            await page.setViewportSize({ width, height: 800 });
            for (const sel of UTILS) {
                await expect(page.locator(sel), `${sel} @ ${width}px`).toBeInViewport();
            }
        }
        // Condensed layout: the cluster shows without opening the menu, while
        // the content links stay collapsed behind the toggle.
        await expect(page.locator('nav ul.nav__links')).not.toBeVisible();

        // 16px off-centre is outside the 24px box but inside the widened hit
        // area — a realistic finger miss, which used to land on nothing.
        for (const sel of UTILS) {
            for (const dy of [-16, 16]) {
                expect(await hitsAt(page, sel, 0, dy), `${sel} tapped ${dy}px off centre`).toBe(true);
            }
        }

        // A reader who turns the browser font up used to lose kiosk and the
        // invert toggle off the right edge between ~1010 and 1080px, because the
        // breakpoint was a fixed 1000px while the nav's contents scale in ch/rem.
        // Only the real browser setting reproduces this — a JS-set root
        // font-size does not move media-query em — hence CDP.
        test.skip(browserName !== 'chromium', 'Page.setFontSizes is Chromium-only');
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Page.setFontSizes', { fontSizes: { standard: 24, fixed: 24 } });
        for (const width of [1010, 1040, 1080]) {
            await page.setViewportSize({ width, height: 800 });
            await page.goto('/');
            for (const sel of UTILS) {
                await expect(page.locator(sel), `${sel} @ ${width}px, 24px browser font`).toBeInViewport();
            }
        }
    });

    test('the green marker tracks the section being read, and anchors land at once', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto('/index.html');

        const marker = () => page.evaluate(() =>
            [...document.querySelectorAll('.nav__links a')]
                .filter((a) => a.classList.contains('nav__link--current'))
                .map((a) => a.textContent.trim())
                .join(','));

        // Park a section's top inside the spy's band (10–25% of the viewport) and
        // read back which entry lights up. The spy used to watch only #about and
        // #contact, so everything between them fell through to "no section in
        // view" and re-lit /wir — the marker claimed "wir" while the reader was
        // at "nächste termine" or "keep the lights on", two screens further down.
        // Since the homepage carries a teaser for every nav entry, each section
        // lights its own entry — the teasers via data-nav, though the link they
        // light leads to a page of its own.
        const parkAt = async (id) => {
            await page.evaluate((sid) => {
                const top = document.getElementById(sid).getBoundingClientRect().top + scrollY;
                window.scrollTo({ top: top - innerHeight * 0.12, behavior: 'instant' });
            }, id);
            // The observer reports on the next rendering opportunity, not synchronously.
            await page.waitForTimeout(120);
            return marker();
        };

        // In the page's order, so every step is a hand-over from the entry before.
        expect(await parkAt('next-events'), '#next-events teases /termine').toBe('/termine');
        expect(await parkAt('about'), '#about is what /wir points at').toBe('/wir');
        expect(await parkAt('raum'), '#raum teases /raum').toBe('/raum');
        expect(await parkAt('support'), '#support teases /support').toBe('/support');
        expect(await parkAt('pinnwand'), '#pinnwand teases /pinnwand').toBe('/pinnwand');
        expect(await parkAt('contact'), '#contact is what /kontakt points at').toBe('/kontakt');
        // A section the nav has no entry for clears the marker rather than
        // borrowing someone else's. The hero is the one that can reach the band;
        // Freund*innen sits too close to the page end to be scrolled up into it.
        expect(await parkAt('home'), 'no nav entry owns the hero').toBe('');

        // A hash change (a section's own "#", back/forward) re-runs the page
        // marker, which on the homepage used to resolve every hash but #contact
        // to /wir — and with the band already settled, the spy never corrected it.
        await parkAt('raum');
        await page.evaluate(() => { location.hash = '#raum'; });
        await expect.poll(marker, { message: '#raum hash re-lit someone else' }).toBe('/raum');
        await page.waitForTimeout(150);
        expect(await marker(), 'and it stays on /raum').toBe('/raum');

        // Anchor jumps land instead of panning. Measured with no wait at all after
        // the click: `scroll-behavior: smooth` needed ~900ms for this distance and
        // was barely 100px in by now, so "already most of the way there" is a
        // claim only an instant jump can meet. Half the distance, not all of it,
        // keeps the gate off the exact landing offset (scroll-padding-top owns that).
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
        const target = await page.evaluate(() =>
            document.getElementById('contact').getBoundingClientRect().top + scrollY);
        await page.locator('.nav__links a[href="index.html#contact"]').click();
        const landed = await page.evaluate(() => Math.round(scrollY));
        expect(landed, 'anchor jump must not animate').toBeGreaterThan(target / 2);
        // The marker is the one thing here that may NOT be read synchronously:
        // `hashchange` is delivered as its own task and the spy reports on the
        // next rendering opportunity, so a bare read right after the click is a
        // race — it caught "" once on an otherwise green run. The jump is what
        // has to be instant; the marker only has to arrive.
        await expect.poll(marker, { message: 'marker never caught up with the jump' })
            .toBe('/kontakt');
    });

    test('the marker survives the clean URLs production actually serves', async ({ page }) => {
        // Production 308-redirects /events.html → /events, so the address bar
        // never shows the extension. The local server hands out real .html
        // files, which is why this only ever broke live: normalizePageFile fell
        // through to "index.html" for anything without an extension, and on
        // "index.html" the matcher picks the homepage's own /wir link. Clicking
        // /termine landed you on /events with "wir" lit up.
        //
        // Rewrite the document request instead of teaching the test server clean
        // URLs: an in-page href must still be the .html form (see CLAUDE.md), and
        // a server that resolves both would quietly retire that rule.
        const clean = async (path, file) => {
            await page.route(`**${path}`, async (route) => {
                if (route.request().resourceType() !== 'document') return route.fallback();
                await route.fulfill({ path: file, contentType: 'text/html; charset=utf-8' });
            });
        };
        await clean('/events', 'events.html');
        await clean('/support', 'support.html');
        await clean('/pinnwand', 'pinnwand.html');
        await clean('/raum-nutzen', 'raum-nutzen.html');

        const marker = () => page.evaluate(() =>
            [...document.querySelectorAll('.nav__links a')]
                .filter((a) => a.classList.contains('nav__link--current'))
                .map((a) => a.textContent.trim())
                .join(',') || '-');

        for (const [url, expected] of [
            ['/events', '/termine'],
            ['/support', '/support'],
            ['/pinnwand', '/pinnwand'],
            ['/raum-nutzen', '/raum'],
        ]) {
            await page.goto(url);
            await page.waitForLoadState('domcontentloaded');
            expect(await marker(), `${url} must light its own nav entry`).toBe(expected);
        }

        // Directory URLs keep resolving to their index — "/lite/" is index.html,
        // not lite.html, and nothing in the nav may claim it.
        await page.goto('/lite/');
        expect(await page.evaluate(() => document.querySelectorAll('.nav__link--current').length),
            '/lite/ has no shared nav to mark').toBe(0);
    });
});

// ─── Events Page ─────────────────────────────────────────────────────────────

test.describe('Events page', () => {
    test('loads with title, list section and subscribe links', async ({ page }) => {
        await page.goto('/events.html');
        await expect(page).toHaveTitle(/Veranstaltungen/);
        await expect(page.locator('#events-list')).toBeVisible();
        await expect(page.locator('.events-subscribe__btn').first()).toBeVisible();
        await expect(page.locator('#linkup-info-btn')).toBeVisible();

        // RSS feed links in head: the events feed and the pinnwand feed (every
        // page carries both — tests/markup.spec.mjs gates that; here only the
        // events one is pinned, by title, since the selector alone is ambiguous).
        const href = await page
            .locator('link[type="application/rss+xml"][title="bitcircus101 Termine"]')
            .getAttribute('href');
        expect(href).toContain('feed.xml');

        // Wait for JS to finish rendering
        await page.waitForFunction(() => {
            return document.querySelector('.event-card') ||
                   document.querySelector('.events-empty') ||
                   document.querySelector('.events-fallback');
        }, { timeout: 8000 });

        // Back link
        await expect(page.locator('.back-link a')).toBeVisible();
    });

    test('without JavaScript the list shows its hint at natural height', async ({ browser }) => {
        // The busy-state CSS reserves a viewport of height for the list, and
        // the attribute has to be in the markup (see events.html). With
        // scripting off nothing ever removes it, so a second rule takes the
        // reservation back for that render — this is the one place it shows.
        const context = await browser.newContext({ javaScriptEnabled: false });
        const page = await context.newPage();
        await page.goto('/events.html');
        const list = page.locator('#events-list');
        // textContent, not toContainText: Playwright's text matchers read the
        // rendered text and skip <noscript> even when its children are laid out.
        const probe = await list.evaluate((el) => ({
            text: el.textContent,
            cards: el.querySelectorAll('.event-card').length,
            height: el.getBoundingClientRect().height,
        }));
        expect(probe.text).toContain('JavaScript wird');
        expect(probe.cards, 'scripting was off, so nothing rendered cards').toBe(0);
        expect(probe.height, 'the no-JS hint must not sit above a screen of reserved space').toBeLessThan(300);
        // The w/a/s/d line promises a mode only main.js provides.
        await expect(page.locator('.footer__keys'), 'the nerd-mode line shows without JavaScript').toBeHidden();
        await context.close();
    });
});

// ─── Events Content & Functionality ──────────────────────────────────────────
// These tests serve a deterministic events-data.json (tests/fixtures) instead
// of whatever the live calendar returned. Before, a missing or empty file —
// every local checkout, and CI whenever the sync fetch failed — made them
// return early and pass without asserting anything.

test.describe('Events content', () => {
    test.beforeEach(async ({ page }) => {
        await useEventsFixture(page);
    });

    test('the footer says closed with the next event, open only while one runs', async ({ page }) => {
        const data = buildEventsData();
        const [first] = data.events;
        const at = (time, days = 0) => {
            const d = new Date(`${first.date}T${time}:00`);
            d.setDate(d.getDate() + days);
            return d;
        };
        // Neither may become the next event: a friend's and a cancelled one.
        const before = at('12:00', -1);
        const day = `${before.getFullYear()}-${String(before.getMonth() + 1).padStart(2, '0')}-${String(before.getDate()).padStart(2, '0')}`;
        data.events.push(
            { ...first, id: 'friend', source: 'Datenburg e.V.', date: day, endDate: day },
            { ...first, id: 'cancelled', title: 'ABGESAGT: Linkup', date: day, endDate: day });
        first.title = 'Hardware Hackingabend mit einem wirklich sehr langen Titel für schmale Bildschirme';
        await useEventsFixture(page, data);
        await page.setViewportSize({ width: 320, height: 640 });
        await page.clock.install({ time: before });
        // A generated page: the link must resolve from its deeper directory too.
        await page.goto('/calendar/');
        const state = page.locator('.footer__state');
        const link = page.locator('.footer__next-link');
        await expect(state).toHaveText('CLOSED - next event:');
        await expect(link).toContainText(/^(so|mo|di|mi|do|fr|sa) \d\d\.\d\d\. 19:00 · Hardware/);
        expect(await link.evaluate((a) => new URL(a.href).pathname)).toBe(`/e/${first.id}/`);
        const box = await link.boundingBox();
        expect(box.height, 'tap target').toBeGreaterThanOrEqual(40);
        expect(box.x + box.width, 'the link leaves the phone screen').toBeLessThanOrEqual(320);
        expect(await page.evaluate(() => document.querySelector('.footer__bar').scrollWidth)).toBeLessThanOrEqual(320);
        await page.locator('.footer__funding-bar').click();
        const info = await page.locator('.footer__funding-info').boundingBox();
        expect(info.x, 'the funding popover leaves the phone screen').toBeGreaterThanOrEqual(0);
        expect(info.x + info.width, 'the funding popover leaves the phone screen').toBeLessThanOrEqual(320);
        await page.keyboard.press('Escape');

        // The open page follows the clock.
        await page.clock.setSystemTime(at('20:00'));
        await page.clock.runFor(61_000);
        await expect(state).toHaveText('OPEN - now:');
        await expect(link).toHaveText(first.title);
        await page.clock.setSystemTime(at('22:30'));
        await page.clock.runFor(61_000);
        await expect(state).toHaveText('CLOSED - next event:');
        await expect(link).toContainText('Lötworkshop');
    });

    test('tags, filtering and month grouping work when events are loaded', async ({ page }) => {
        // Layout stability: the list starts as one line of "lade termine" and
        // grows to thousands of pixels once the data lands. Before the busy
        // state reserved a viewport of height, that growth pushed the footer
        // out of view — a shift of 0.39, measured on the live page. The
        // observer is installed before navigation so it sees every frame.
        await page.addInitScript(() => {
            window.__cls = 0;
            new PerformanceObserver((list) => {
                for (const e of list.getEntries()) if (!e.hadRecentInput) window.__cls += e.value;
            }).observe({ type: 'layout-shift', buffered: true });
        });
        // Hold the data back so the loading state is painted first — an
        // instant fixture answer can land before the first frame, and a
        // page that never showed its loading state cannot shift out of it.
        await useEventsFixture(page, undefined, { delayMs: 250 });
        await page.goto('/events.html');
        await expect(page.locator('.event-card').first()).toBeVisible();
        await expect(page.locator('.events-filter')).toBeVisible();
        // Settle: the sync line and the header measurement render after the
        // cards, and layout-shift entries arrive a frame after the shift.
        await page.waitForLoadState('networkidle');
        const cls = await page.evaluate(() => new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.__cls)))));
        expect(cls, 'rendering the list must not shift the page').toBeLessThan(0.1);

        // Tags present
        expect(await page.locator('.event-tag').count()).toBeGreaterThan(0);

        // Month groups
        expect(await page.locator('.events-month').count()).toBeGreaterThan(0);

        await expect(page.locator('.events-toolbar')).toBeVisible();
        await expect(page.locator('#events-src-datenburg')).toBeVisible();

        // The default view is what happens at bitcircus101: ours and the home
        // source ("veranstaltet von", linking the group's site), a friend's
        // cards only once its box is ticked — and they read as external.
        await expect(page.locator('.event-card')).toHaveCount(5);
        const origin = page.locator('.event-card__origin');
        await expect(origin).toHaveCount(1);
        await expect(origin).toHaveText('veranstaltet von Look at my toys! my.stim.toys/workshops ↗');
        await expect(origin).toHaveAttribute('href', 'https://my.stim.toys/workshops');
        await expect(origin).toHaveAttribute('target', '_blank');
        await page.locator('#events-src-datenburg').check();
        await expect(page.locator('.event-card')).toHaveCount(7);
        await expect(origin.filter({ hasText: 'externer Termin von Datenburg e.V. datenburg.org ↗' })).toHaveCount(2);
        await expectHitZones(page, [['a.event-card__origin', 44, 44]]);
        await page.locator('#events-src-datenburg').uncheck();
        await expect(page.locator('.event-card')).toHaveCount(5);

        // Filter bar
        await expect(page.locator('.events-filter')).toBeVisible();
        const countBefore = await page.locator('.event-card').count();
        const firstTag = page.locator('.events-filter__tag').first();
        await firstTag.click();
        await expect(firstTag).toHaveClass(/active/);
        const countAfter = await page.locator('.event-card').count();
        expect(countAfter).toBeGreaterThan(0);
        expect(countAfter).toBeLessThanOrEqual(countBefore);

        // Reset
        await page.locator('.events-filter__clear').click();
        expect(await page.locator('.event-card').count()).toBe(countBefore);

        // Type markers: classes are emitted AND the CSS is wired (guards the
        // dead-class regression — the classes existed unstyled for months)
        expect(
            await page.locator('.event-card--linkup, .event-card--workshop, .event-card--special').count()
        ).toBeGreaterThan(0);
        const borderStyle = await page.locator('.event-card').first()
            .evaluate((el) => getComputedStyle(el).borderLeftStyle);
        expect(borderStyle).not.toBe('none');

        // Tap zones. The one to watch is the toolbar LABEL, not the 16x16
        // checkbox inside it: the label is what a tap actually activates, so it
        // is the target whose size counts.
        //
        // The chips are gated at 25, not 24. Their bare 22.4px box already
        // measures 24 once this probe rounds to whole pixels, so a 24 threshold
        // would pass with the widening removed — a gate that cannot go red. 25
        // pins the +4px the CSS adds (measured: 26) with a pixel to spare. They
        // stop there because they wrap into rows only 4px apart; 44 would need
        // a visibly roomier row gap.
        await expectHitZones(page, [
            ['.events-toolbar__label', 44, 44],
            ['.events-filter__tag',    24, 25],
            ['a.event-card__location', 44, 44],
            ['.event-action',          44, 44],
        ]);
    });

    test('URL state and search round-trip, and survive a friend\'s calendar switching on', async ({ page, isMobile }) => {
        await page.goto('/events.html');
        await expect(page.locator('.event-card').first()).toBeVisible();

        // Chip click lands in the URL
        const countBefore = await page.locator('.event-card').count();
        const firstTag = page.locator('.events-filter__tag').first();
        const tagName = await firstTag.getAttribute('data-tag');
        await firstTag.click();
        await expect(page).toHaveURL(/[?&]tags=/);
        const filteredCount = await page.locator('.event-card').count();

        // Reloading the shared URL restores chip state and result set
        await page.goto(page.url());
        const restoredTag = page.locator(`.events-filter__tag[data-tag="${tagName}"]`);
        await expect(restoredTag).toHaveClass(/active/);
        await expect(restoredTag).toHaveAttribute('aria-pressed', 'true');
        expect(await page.locator('.event-card').count()).toBe(filteredCount);

        // Search narrows further and lands in the URL (debounced)
        const title = await page.locator('.event-card__title').first().textContent();
        const token = title.split(/\s+/).sort((a, b) => b.length - a.length)[0];
        await page.locator('#events-search').fill(token);
        await expect(page).toHaveURL(/[?&]q=/);
        expect(await page.locator('.event-card').count()).toBeGreaterThan(0);

        // The search × hides itself with the query: the keyboard goes back
        // to the field, not to <body>
        await page.locator('.events-search__clear').focus();
        await page.keyboard.press('Enter');
        await expect(page.locator('#events-search')).toBeFocused();
        await expect(page.locator('#events-search')).toHaveValue('');
        await expect(page).not.toHaveURL(/[?&]q=/);
        // On a touch screen the × clears without the hand-back: focusing the
        // field there would pop the on-screen keyboard straight back up. A
        // mouse click hands back like the keyboard, and so does a key press
        // after a tap — the tap is not remembered.
        const clearSearch = async (how) => {
            await page.locator('#events-search').fill(token);
            await expect(page).toHaveURL(/[?&]q=/);
            const x = page.locator('.events-search__clear');
            if (how === 'tap') await x.tap();
            else if (how === 'click') await x.click();
            else { await x.focus(); await page.keyboard.press('Enter'); }
            await expect(page.locator('#events-search')).toHaveValue('');
        };
        if (isMobile) {
            await clearSearch('tap');
            await expect(page.locator('#events-search')).not.toBeFocused();
            // A finger that touched the × and slid off: no click follows.
            await page.locator('#events-search').fill(token);
            await page.locator('.events-search__clear').dispatchEvent('pointerdown', { pointerType: 'touch' });
            await clearSearch('key');
        } else {
            await clearSearch('click');
        }
        await expect(page.locator('#events-search')).toBeFocused();

        // Nonsense query shows the search empty state
        await page.locator('#events-search').fill('zzzqqqxyz');
        await expect(page.locator('.events-empty')).toBeVisible();

        // Its reset clears tags + search and the URL query, and lands the
        // keyboard on the first chip — the list it sat in is gone
        await page.locator('.events-empty__reset').focus();
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(/\/events\.html(#.*)?$/);
        expect(await page.locator('.event-card').count()).toBe(countBefore);
        await expect(page.locator('.events-filter__tag').first()).toBeFocused();

        // The filter bar's own reset, the same way — it hides itself on use
        await page.locator('#events-search').fill(token);
        await expect(page).toHaveURL(/[?&]q=/);
        await page.locator('.events-filter__clear').focus();
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(/\/events\.html(#.*)?$/);
        expect(await page.locator('.event-card').count()).toBe(countBefore);
        await expect(page.locator('.events-filter__tag').first()).toBeFocused();

        // Regression: switching a friend's calendar on must not wipe an active
        // tag filter (removeFilterBar used to clear the filters as a side effect)
        await page.locator(`.events-filter__tag[data-tag="${tagName}"]`).click();
        await page.locator('#events-src-datenburg').check();
        const survivor = page.locator(`.events-filter__tag[data-tag="${tagName}"]`);
        if (await survivor.count()) {
            await expect(survivor).toHaveClass(/active/);
        }
        await expect(page).toHaveURL(/[?&]tags=/);
        await expect(page).toHaveURL(/[?&]mit=datenburg/);
        // Reloading the shared URL restores the box
        await page.goto(page.url());
        await expect(page.locator('#events-src-datenburg')).toBeChecked();
        // The old nur=bc asked for what is the default now: read, honoured, dropped
        await page.goto('/events.html?nur=bc');
        await expect(page.locator('.event-card').first()).toBeVisible();
        await expect(page.locator('#events-src-datenburg')).not.toBeChecked();
        await expect(page).toHaveURL(/\/events\.html$/);
        // mit= keeps known ids only, lowercased, in config order — a stale or
        // mistyped one drops out and must not count as "every calendar on"
        await page.goto('/events.html?mit=bogus,DATENBURG');
        await expect(page.locator('#events-src-datenburg')).toBeChecked();
        await expect(page).toHaveURL(/[?&]mit=datenburg$/);
        await page.goto('/events.html?mit=bogus');
        await expect(page.locator('.event-card').first()).toBeVisible();
        await expect(page).toHaveURL(/\/events\.html$/);
        await expect(page.locator('#events-feed-scope')).toBeHidden();
    });

    test('subscribe buttons follow the filter, and say so when no feed matches', async ({ page }) => {
        const data = buildEventsData();
        // A second friend, so "some but not all" has a case. No cards needed:
        // a configured source has a feed even at zero events.
        data.sources.push({ id: 'kult', name: 'Kult 41', relation: 'friend', fetchedAt: data.lastSync,
            status: 'ok', events: 0, hash: '0123456789abcdef', changedAt: null });
        data.feeds.sources.kult = { name: 'Kult 41', relation: 'friend',
            ics: '/feeds/source/kult.ics', rss: '/feeds/source/kult.xml', count: 0 };
        await useEventsFixture(page, data);
        await page.goto('/events.html');
        await expect(page.locator('.event-card').first()).toBeVisible();

        const note = page.locator('#events-feed-scope');
        const split = page.locator('#events-feed-split');
        const rssBtn = page.locator('[data-feed="rss"]');
        const rssDefault = await rssBtn.getAttribute('href');

        // One listed tag → the buttons point at exactly that tag's feed
        await page.locator('.events-filter__tag[data-tag="#hardware"]').click();
        await expect(note).toBeVisible();
        expect(await rssBtn.getAttribute('href')).toBe('/feeds/tag/hardware.xml');
        await expect(split).toBeHidden();

        // Two tags are no single scope: defaults return and the box names the
        // per-tag feeds instead of quietly handing out the unfiltered one
        await page.locator('.events-filter__tag[data-tag="#linux"]').click();
        await expect(note).toBeHidden();
        expect(await rssBtn.getAttribute('href')).toBe(rssDefault);
        await expect(split).toBeVisible();
        const links = split.locator('.events-subscribe__scope-links a');
        await expect(links).toHaveCount(2);
        await expect(links.first()).toHaveAttribute('href', '/feeds/tag/hardware.xml');

        // One friend's calendar on: ours plus theirs is no single feed — the
        // box names both parts instead of handing out either alone
        await page.locator('.events-filter__clear').click();
        await page.locator('#events-src-datenburg').check();
        await expect(note).toBeHidden();
        expect(await rssBtn.getAttribute('href')).toBe(rssDefault);
        await expect(split).toBeVisible();
        await expect(links).toHaveCount(2);
        await expect(links.nth(0)).toHaveAttribute('href', '/feed.xml');
        await expect(links.nth(0)).toHaveText('im bitcircus101');
        await expect(links.nth(1)).toHaveAttribute('href', '/feeds/source/datenburg.xml');
        await expect(links.nth(1)).toHaveText('Datenburg e.V.');

        // Every friend's calendar on: that is the all-in-one feed
        await page.locator('#events-src-kult').check();
        await expect(note).toBeVisible();
        await expect(note.locator('.events-subscribe__scope-tag')).toHaveText('alle kalender');
        expect(await rssBtn.getAttribute('href')).toBe('/feeds/all.xml');
        await expect(split).toBeHidden();

        // A tag on top of a friend's calendar: no feed is exact — defaults, no note
        await page.locator('.events-filter__tag[data-tag="#hardware"]').click();
        await expect(note).toBeHidden();
        await expect(split).toBeHidden();
        expect(await rssBtn.getAttribute('href')).toBe(rssDefault);
    });

    test('sync status labels are shown when data is available', async ({ page }) => {
        await page.goto('/events.html');
        await expect(page.locator('.event-card').first()).toBeVisible();

        const syncEl = page.locator('#events-last-sync');
        await expect(syncEl).toBeVisible({ timeout: 5000 });
        const sources = syncEl.locator('.sync-source');
        expect(await sources.count()).toBeGreaterThan(0);
        const bar = await sources.first().locator('.sync-source__bar').textContent();
        expect(bar).toMatch(/^\[.*\]$/);
        const ago = await sources.first().locator('.sync-source__ago').textContent();
        expect(ago).toMatch(/jetzt|vor \d+ (min|h)/);
        // Row 2 carries the content-change age from changedAt (fixture: 73 h on
        // our own calendar, 90 min on Datenburg) and nothing at all while no
        // change has been seen yet (null, Look at my toys!).
        const row2 = (name) => sources.filter({ hasText: name }).locator('.sync-source__events');
        await expect(row2('bitcircus101')).toContainText('geändert vor 3 Tagen');
        await expect(row2('Datenburg e.V.')).toContainText('geändert vor 1 h 30 min');
        await expect(row2('Look at my toys!')).not.toContainText('geändert');
    });
});

// ─── Goals Page ──────────────────────────────────────────────────────────────

test.describe('Funding goals (fused into support.html)', () => {
    test('donations.html instant-redirects to support.html (kept for the search index)', async ({ request }) => {
        // donations.html is in the search index; it stays as an instant
        // meta-refresh redirect to the renamed support.html (deliberately no
        // noindex) so ranking and existing hits move over via refresh + canonical.
        const res = await request.get('/donations.html');
        expect(res.status()).toBe(200);
        const html = await res.text();
        // The refresh target stays relative (works on a plain local file server
        // too); the canonical must name the clean URL the site actually serves.
        expect(html).toMatch(/http-equiv=["']refresh["'][^>]*support\.html/i);
        expect(html).toMatch(/rel=["']canonical["'][^>]*bitcircus101\.de\/support["']/i);
    });

    test('support.html renders funding panels with ASCII bars, progressbar a11y and donate links', async ({ page }) => {
        // The footer percent is stamped into the HTML at build time
        // (inject-layout.mjs, data-funding) — no page may fetch funding.json,
        // and finanz.json is fetched exactly once (the pulse used to fetch it
        // a second time from its own file).
        const dataRequests = [];
        page.on('request', (req) => {
            const m = req.url().match(/\/(funding|finanz)\.json$/);
            if (m) dataRequests.push(m[1]);
        });
        await page.goto('/support.html');
        await expect(page).toHaveTitle(/Unterstütz/);
        await expect(page.locator('.footer__status')).toContainText(/\d+%/);

        // Wait for JS (finanz.js / projects.js) to render panels (or a fallback)
        // before asserting.
        await page.waitForFunction(() =>
            document.querySelector('.projekt-panel') ||
            document.querySelector('.projekte-fallback') ||
            document.querySelector('.projekte-empty'),
            { timeout: 8000 });
        expect(dataRequests, 'one finanz.json fetch, no funding.json fetch').toEqual(['finanz']);

        // One-time funding panels live in #projekte-list; scope here so the bar
        // assertions can't accidentally pick up a barless monatlich card (which
        // also uses .projekt-panel) regardless of seed/DOM order.
        const panels = page.locator('#projekte-list .projekt-panel');
        const count = await panels.count();
        // This used to be `if (count === 0) return;` — a silent pass that turned
        // a broken renderer into a green run. finanz.json is tracked on main, so
        // every checkout and every CI job has seed data: zero panels is a defect,
        // not an environment.
        expect(count, 'finanz.json is tracked and seeded — zero panels means the renderer broke')
            .toBeGreaterThan(0);

        // Recurring monthly costs render as projekt-panel cards in their OWN
        // always-visible block, but with no progress bar — the type-split fix,
        // so a monthly cost is never folded into the one-time total (which
        // would mix one-off and recurring money).
        const monatlich = page.locator('#kosten-monatlich');
        await expect(monatlich.locator('.projekt-panel--monatlich').first()).toBeVisible();
        await expect(monatlich).toContainText('Monat');
        expect(await monatlich.locator('[role="progressbar"]').count()).toBe(0);

        // tuwat is its own always-visible section: Aufgaben / Vorhaben / Aktionen.
        await expect(page.locator('#tatkraft .tuwat-group')).toHaveCount(3);

        // progressbar exposes a numeric aria-valuenow
        const firstBar = panels.first().locator('.projekt-bar[role="progressbar"]');
        await expect(firstBar).toHaveAttribute('aria-valuenow', /^\d+$/);

        // bar is pure ASCII (block / shade glyphs), not an image
        const filled = await panels.first().locator('.projekt-bar__filled').textContent();
        const empty = await panels.first().locator('.projekt-bar__empty').textContent();
        expect(filled + empty).toMatch(/[█░]/);

        // Donate link follows the shared href policy (FinanzCore.donateTarget):
        // a project with its OWN Ko-fi page opens it rel-hardened in a new tab;
        // without one (the seed case) it stays on-site and jumps to #dauerhaft —
        // generic links never bounce to a bare Ko-fi profile out of context.
        const donate = panels.first().locator('.projekt-action--donate');
        const donateHref = await donate.getAttribute('href');
        if (/ko-fi\.com/.test(donateHref)) {
            expect(await donate.getAttribute('rel')).toContain('noopener');
            expect(await donate.getAttribute('target')).toBe('_blank');
        } else {
            expect(donateHref).toMatch(/#dauerhaft$/);
            expect(await donate.getAttribute('target')).toBeNull();
        }

        // back link present — there is deliberately NO grand-total bar: one-time
        // and recurring costs are shown per item and never summed into one figure.
        expect(await page.locator('.projekt-bar--total').count()).toBe(0);
        await expect(page.locator('.back-link a')).toBeVisible();
    });

    test('funding pulse stays hidden without data, and leaks no figures with it', async ({ page }) => {
        // No fixture: the seed finanz.json carries no `pulse`, so the block must
        // render nothing at all rather than an empty box or a bare prompt line.
        await page.goto('/support.html');
        await expect(page.locator('#projekte-list .projekt-panel').first()).toBeVisible();
        await expect(page.locator('#funding-pulse')).toBeHidden();
        expect((await page.locator('#funding-pulse').textContent()).trim()).toBe('');

        // With data, served through page.route so the assertions below cannot
        // silently pass on an absent element (a guarded test is a no-op test).
        await page.route('**/finanz.json', async (route) => {
            const res = await route.fetch();
            const data = await res.json();
            data.pulse = { updated: '2026-09-01', levels: [0, 3, 3, 5, 4, 6, 5, 7] };
            await route.fulfill({ response: res, json: data });
        });
        await page.goto('/support.html');

        const pulse = page.locator('#funding-pulse');
        await expect(pulse).toBeVisible();

        // The whole point of the pulse: rhythm, no readable figures. One glyph
        // per level, and nothing that could be mistaken for an amount.
        const glyphs = await pulse.locator('.pulse-sparkline__glyphs').textContent();
        expect(glyphs).toMatch(/^[▁▂▃▄▅▆▇█]{8}$/u);
        const text = await pulse.textContent();
        expect(text).not.toMatch(/\d/);
        expect(text).not.toContain('€');
        expect(text).not.toContain('%');

        // Screen readers get the caveat, not just eight anonymous blocks.
        expect(await pulse.getAttribute('aria-label')).toMatch(/keine exakten Beträge/);
        await expect(pulse.locator('.pulse-sparkline__glyphs')).toHaveAttribute('aria-hidden', 'true');
    });
});

// ─── Subpages ────────────────────────────────────────────────────────────────

test.describe('Support page', () => {
    test('online support options are directly visible — no consent gate, no embeds', async ({ page }) => {
        await page.goto('/support.html');
        await expect(page).toHaveTitle(/Unterstütz/);
        await expect(page.locator('#support-heading')).toContainText(
            /bitcircus101 unterstützen: Licht anlassen/,
        );

        // The consent banner and the embedded Ko-fi widget are gone: PayPal and
        // Ko-fi are plain outbound links now, so nothing third-party loads here.
        await expect(page.locator('#site-notice')).toHaveCount(0);
        await expect(page.locator('#kofiframe')).toHaveCount(0);

        // Both online options are reachable straight away — no click-through
        // gate — and open rel-hardened in a new tab.
        const paypal = page.locator('#donation-fallback a[href*="paypal.com/paypalme"]');
        await expect(paypal).toBeVisible();
        expect(await paypal.getAttribute('rel')).toContain('noopener');
        expect(await paypal.getAttribute('target')).toBe('_blank');
        await expect(
            page.locator('#donation-fallback a[href*="ko-fi.com/bmabma"]'),
        ).toBeVisible();
    });
});

test.describe('Pinnwand', () => {
    // The clock is pinned so "expired" and "not up yet" mean something: the
    // fixture's four postings sit at known distances from this day. LOCAL time,
    // no trailing Z — a UTC instant lands on the previous day in a negative
    // offset, which would silently change which postings are up.
    const NOW = new Date('2026-09-15T12:00:00');

    test('shows only what is up today, newest first, and the empty board invites the first note', async ({ page }) => {
        await page.clock.install({ time: NOW });
        // Layout stability: the invite note used to arrive with the postings
        // and pushed the how-to section down by a card on every visit (0.075,
        // Lighthouse mobile). It is static markup now; the observer is armed
        // before navigation and the fixture is held back so the loading state
        // is painted before the cards land.
        await page.addInitScript(() => {
            window.__cls = 0;
            new PerformanceObserver((list) => {
                for (const e of list.getEntries()) if (!e.hadRecentInput) window.__cls += e.value;
            }).observe({ type: 'layout-shift', buffered: true });
        });
        await useJobsFixture(page, undefined, { delayMs: 250 });
        await page.goto('/pinnwand.html');

        // Two of four: one expired two days ago, one starts next month. The two
        // static notes (sample, invite) sit outside #jobs-postings, so counting
        // that container counts real cards only.
        const cards = page.locator('#jobs-postings .job-panel');
        await expect(cards).toHaveCount(2);
        await expect(page.locator('#jobs-list .job-panel--invite')).toHaveCount(1);
        // Real postings retire the sample note — it is the empty wall's filler,
        // not a card to stand between vacancies.
        await expect(page.locator('#jobs-sample')).toBeHidden();

        // A taken note wears the accent frame, the empty permanent slot stays
        // ink — that contrast IS the visibility those slots are for. The
        // expected colour is read out of the token, never written down here, so
        // repainting --accent repaints the assertion with it.
        const frames = await page.evaluate(() => {
            const probe = document.createElement('span');
            probe.style.color = 'var(--accent)';
            document.body.appendChild(probe);
            const accent = getComputedStyle(probe).color;
            probe.remove();
            const border = (sel) =>
                getComputedStyle(document.querySelector(sel)).borderTopColor;
            return {
                accent,
                posting: border('#jobs-postings .job-panel'),
                sample: border('#jobs-sample'),
                invite: border('#jobs-invite'),
            };
        });
        expect(frames.posting, 'a real posting must wear the accent frame').toBe(frames.accent);
        expect(frames.sample, 'the sample note must wear it too').toBe(frames.accent);
        expect(frames.invite, 'the permanent slot must stay ink').not.toBe(frames.accent);
        await expect(page.locator('#job-expired-gmbh-2026-08')).toHaveCount(0);
        await expect(page.locator('#job-future-ag-2026-10')).toHaveCount(0);

        // Newest `from` first — the order is the whole point of activeEntries().
        await expect(cards.nth(0)).toHaveAttribute('id', 'job-bytewerk-2026-09');
        await expect(cards.nth(1)).toHaveAttribute('id', 'job-acme-2026-09');

        // Both ends on the card. Half-open runtime, shown as a date: 10.09. + 1
        // month runs to 09.10., 01.09. + 3 months to 30.11. — the day BEFORE the
        // anniversary.
        await expect(cards.nth(0).locator('.job-panel__dates'))
            .toHaveText('hängt seit 10.09.2026 · läuft bis 09.10.2026');
        await expect(cards.nth(1).locator('.job-panel__dates'))
            .toHaveText('hängt seit 01.09.2026 · läuft bis 30.11.2026');
        // And how it is READ: the separator is aria-hidden, so the spaces around
        // it have to sit outside it or the two dates fuse into one token.
        expect(await spokenText(cards.nth(0).locator('.job-panel__dates')))
            .toBe('hängt seit 10.09.2026 läuft bis 09.10.2026');
        // Company and place on one line, the kind of work as tags below it.
        await expect(cards.nth(0).locator('.job-panel__company')).toHaveText('Bytewerk eG · Bonn');
        await expect(cards.nth(1).locator('.job-panel__tags li')).toHaveText(['Vollzeit', 'Teilzeit']);
        await expect(cards.nth(1).locator('.job-panel__tags')).toHaveAttribute('aria-label', 'Anstellungsart');
        // Tags, not bullets: the global `ul > li::before` marker would hang a
        // "· " outside the card's left edge.
        expect(await cards.nth(1).locator('.job-panel__tags li').first()
            .evaluate((li) => getComputedStyle(li, '::before').content)).toBe('none');

        // Every real card is a link OUT: https only, new tab, rel-hardened.
        // (The invite note's action stays on the page, so it is not in here.)
        const actions = cards.locator('.job-panel__action');
        await expect(actions).toHaveCount(2);
        for (const a of await actions.all()) {
            expect(await a.getAttribute('href')).toMatch(/^https:\/\//);
            expect(await a.getAttribute('target')).toBe('_blank');
            expect(await a.getAttribute('rel')).toContain('noopener');
        }

        // Unter Chiffre: one of two notes is up (the other expired). A person,
        // not a vacancy — no link out; the one action is a mail to the space
        // with the Chiffre in the subject.
        const chiffre = page.locator('#chiffre-entries .job-panel');
        await expect(chiffre).toHaveCount(1);
        await expect(chiffre).toHaveAttribute('id', 'chiffre-0x2a');
        await expect(chiffre.locator('.job-panel__path')).toHaveText('~/pinnwand/chiffre/0x2a');
        await expect(chiffre.locator('.job-panel__company')).toHaveText('Erfahren · Bonn/Köln oder remote');
        await expect(chiffre.locator('.job-panel__skills li')).toHaveText(['rust', 'embedded']);
        const mail = new URL(await chiffre.locator('.job-panel__action').first().getAttribute('href'));
        expect(mail.protocol).toBe('mailto:');
        expect(mail.pathname).toBe('info@bitcircus101.de');
        expect(mail.searchParams.get('subject')).toBe('CHIFFRE 0x2a');
        expect(mail.searchParams.get('body')).toMatch(/^Hallo 0x2a,/);
        // Its public `contact` adds a second, direct link — the address as given.
        await expect(chiffre.locator('.job-panel__direct'))
            .toHaveAttribute('href', 'mailto:rust-sucht@example.org');
        await expect(page.locator('#chiffre-invite')).toBeVisible();
        await expect(page.locator('#chiffre-list')).not.toHaveAttribute('aria-busy', 'true');

        // The live region stops announcing once the board is rendered.
        await expect(page.locator('#jobs-list')).not.toHaveAttribute('aria-busy', 'true');
        await expect(page.locator('nav a[href="pinnwand.html"]')).toHaveAttribute('aria-current', 'page');

        // The invite note hangs last, below the real ones, and points at the
        // how-to rather than out to a vacancy.
        const invite = page.locator('#jobs-invite');
        await expect(page.locator('#jobs-list .job-panel').last()).toHaveClass(/job-panel--invite/);
        await expect(invite.locator('.job-panel__action')).toHaveAttribute('href', '#aufhaengen');
        await expect(invite.locator('.job-panel__dates')).toHaveCount(0);
        // Its own id namespace: a posting with id "invite" renders #job-invite,
        // so the note may not claim that too.
        await expect(invite).toHaveAttribute('id', 'jobs-invite');

        // The note is also the permanent slot: with `karussell` in the data its
        // title becomes one of the names, linked out like a real card, and the
        // clock (installed above) advances the cycle to the other one. The
        // card opts out of the live region, or every swap would be read aloud.
        await expect(invite).toHaveAttribute('aria-live', 'off');
        const slotLink = invite.locator('.job-panel__title a');
        await expect(slotLink).toHaveCount(1);
        const first = await slotLink.getAttribute('href');
        expect(first).toMatch(/^https:\/\/freund-[ab]\.example$/);
        expect(await slotLink.getAttribute('target')).toBe('_blank');
        expect(await slotLink.getAttribute('rel')).toContain('noopener');
        await expect(slotLink).toHaveText(/^Freund (A|B Langname GmbH x) ↗$/);
        // The swap must not change the card's height: the title is one line by
        // CSS, and the how-to below sits on it. Measured at 320 px, where the
        // 24-character name would wrap to a second line without that rule —
        // the widths the mobile project uses have room for it and prove nothing.
        await page.setViewportSize({ width: 320, height: 568 });
        const heightBefore = (await invite.boundingBox()).height;
        await page.clock.runFor(7000);
        await expect(slotLink).not.toHaveAttribute('href', first);
        expect((await invite.boundingBox()).height, 'the swap changed the card height').toBe(heightBefore);
        // Hovering parks the cycle: the name under the pointer stays put.
        const parked = await slotLink.getAttribute('href');
        await invite.hover();
        await page.clock.runFor(7000);
        await expect(slotLink).toHaveAttribute('href', parked);

        // An empty wall still shows that one note — it IS the empty state. Via
        // the FIXTURE, never against the committed jobs.json, or the first real
        // posting would break this test.
        await page.unroute('**/jobs.json*');
        await useJobsFixture(page, { postings: [] }, { delayMs: 250 });
        await page.goto('/pinnwand.html');
        // Two static notes and nothing else: the leetspeak sample showing what a
        // Zettel looks like, and the invite note that IS the empty state.
        await expect(page.locator('#jobs-list .job-panel')).toHaveCount(2);
        await expect(page.locator('#jobs-sample')).toBeVisible();
        await expect(page.locator('#jobs-sample .job-panel__action'))
            .toHaveAttribute('href', '#aufhaengen');
        // The leetspeak is for the eye: a screen reader gets plain words, not
        // "S drei n eins null r".
        const sample = page.locator('#jobs-sample');
        expect(await spokenText(sample.locator('.job-panel__title')))
            .toBe('Beispiel: Senior Lötkolben-Operator (m/w/d)');
        expect(await spokenText(sample.locator('.job-panel__company')))
            .toBe('hacker & söhne gmbh Bonn oder /dev/remote');
        expect(await spokenText(sample.locator('.job-panel__action')))
            .toBe('so sieht ein Zettel aus ↓');
        await expect(sample.locator('.job-panel__title')).toContainText('S3n10r L0tk0lb3n-0p3r4t0r');
        await expect(page.locator('#jobs-invite')).toBeVisible();
        // No `chiffre` key either: the Chiffre wall is its empty note alone, and
        // that note's CTA opens the folded how-to it points at.
        await expect(page.locator('#chiffre-entries .job-panel')).toHaveCount(0);
        await expect(page.locator('#chiffre-invite')).toBeVisible();
        await page.locator('#chiffre-invite .job-panel__action').click();
        await expect(page.locator('#chiffre-howto')).toHaveAttribute('open', '');
        // No `karussell` key: the static title stands, and it is plain text.
        await expect(page.locator('#jobs-invite .job-panel__title')).toHaveText('Frei für Euren Zettel :)');
        await expect(page.locator('#jobs-invite .job-panel__title a')).toHaveCount(0);
        // The empty wall is the live default — and the case the static note
        // fixes outright: nothing arrives, nothing goes away, nothing moves.
        // With postings the wall grows by exactly their cards; that shift is
        // the content itself and is not gated here. Bound at 0.02: the
        // JS-rendered note alone measured 0.045 in this viewport.
        await page.waitForLoadState('networkidle');
        const cls = await page.evaluate(() => new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.__cls)))));
        expect(cls, 'an empty wall must not shift the how-to below it').toBeLessThan(0.02);
    });

    test('a posting that got past the gate can still not inject or link out unsafely', async ({ page }) => {
        // The second lock, tested on the assumption the first one failed: these
        // five postings would every one be refused by scripts/check-jobs.mjs.
        await page.clock.install({ time: NOW });
        await useJobsFixture(page, buildHostileJobsData());
        await page.goto('/pinnwand.html');

        // Four unusable schemes dropped — javascript:, data:, protocol-relative
        // and an uppercase HTTPS:// that indexOf("https://") does not match.
        const cards = page.locator('#jobs-postings .job-panel');
        await expect(cards).toHaveCount(1);
        expect(await cards.locator('.job-panel__action').getAttribute('href'))
            .toBe('https://ok.example/jobs/real');

        // Nothing executed and nothing was injected: the markup in the fields
        // came back as TEXT, and no element grew out of it.
        expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
        await expect(page.locator('#jobs-list img, #jobs-list svg, #jobs-list script'))
            .toHaveCount(0);
        // The Chiffre wall has the same locks: an id that is no Chiffre never
        // renders (it would land in a mailto: subject), the rest arrives as text.
        await expect(page.locator('#chiffre-list img, #chiffre-list svg, #chiffre-list script'))
            .toHaveCount(0);
        const hostileChiffre = page.locator('#chiffre-entries .job-panel');
        await expect(hostileChiffre).toHaveCount(1);
        await expect(hostileChiffre.locator('.job-panel__title')).toHaveText('<img src=x onerror="window.__pwned = 1">');
        await expect(hostileChiffre.locator('.job-panel__skills li')).toHaveText(['<b>']);
        // A contact that is no bare mailto: gets no link; the way through us stays.
        await expect(hostileChiffre.locator('.job-panel__direct')).toHaveCount(0);
        await expect(hostileChiffre.locator('.job-panel__action')).toHaveCount(1);
        await expect(cards.locator('.job-panel__title'))
            .toHaveText('</h3><svg onload="window.__pwned = 1"></svg>');
        await expect(cards.locator('.job-panel__company'))
            .toHaveText('"><img src=x onerror="window.__pwned = 1"> · </p><img src=x onerror="window.__pwned = 1">');
        // The unknown employment key has no label, so only the known one shows.
        await expect(cards.locator('.job-panel__tags li')).toHaveText(['Vollzeit']);
        // The id lands in an attribute AND in the chrome line — both escaped.
        await expect(cards.locator('.job-panel__path'))
            .toHaveText('~/pinnwand/markup"><img src=x onerror="window.__pwned = 1">');
        // The permanent slot has the same two locks: the javascript: entry is
        // never rendered, the markup-named one lands as text with its https link.
        const slot = page.locator('#jobs-invite .job-panel__title a');
        await expect(slot).toHaveCount(1);
        await expect(slot).toHaveAttribute('href', 'https://ok.example');
        await expect(slot).toHaveText('"><img src=x onerror="window.__pwned = 1"> ↗');
        await expect(page.locator('#jobs-list a[href^="javascript:"]')).toHaveCount(0);

        // A failed fetch says so on BOTH walls: the Chiffre wall's empty note
        // alone would read as "nobody is looking", and neither may stay busy.
        await page.unroute('**/jobs.json*');
        await page.route('**/jobs.json*', (route) => route.fulfill({ status: 500, body: '' }));
        await page.goto('/pinnwand.html');
        await expect(page.locator('#jobs-postings .jobs-fallback__err')).toHaveText('fehlgeschlagen');
        await expect(page.locator('#chiffre-entries .jobs-fallback__err')).toHaveText('fehlgeschlagen');
        await expect(page.locator('#jobs-list')).not.toHaveAttribute('aria-busy', /./);
        await expect(page.locator('#chiffre-list')).not.toHaveAttribute('aria-busy', /./);
    });

    test('the how-to is folded away and opens — by click, and from the wall\'s own CTA', async ({ page }) => {
        await page.clock.install({ time: NOW });
        await useJobsFixture(page, { postings: [] });
        await page.goto('/pinnwand.html');

        // The offer stays open; everything procedural starts collapsed. That is
        // the point of the section — the page is about the wall, not the how-to.
        await expect(page.locator('.jobs-pitch')).toBeVisible();
        const folds = page.locator('#aufhaengen details.jobs-howto');
        await expect(folds).toHaveCount(2);

        // Both folds must stay in the heading outline while collapsed. Here the
        // folded content IS the section's primary content, so a summary with no
        // heading left a screen-reader user navigating by headings with no
        // entry for either block (#53). Read the outline of <main>, which is
        // what such a user actually gets.
        const outline = await page.evaluate(() =>
            [...document.querySelectorAll('main h1, main h2, main h3, main h4')]
                .map((h) => h.tagName + ' ' + h.textContent.trim()));
        expect(outline, 'the how-to headings fell out of the outline')
            .toEqual(expect.arrayContaining([
                'H3 so hängt ihr einen Zettel auf',
                'H3 spielregeln',
            ]));

        // ...and making them headings must not change how they look. Pin only
        // what the CSS sets — not text metrics or wrapping, which depend on the
        // font the machine happens to have. Measured identical to the <span>
        // this replaced: same size as the surrounding note, no heading margin,
        // and none of the "── " marker h3 normally carries.
        const title = page.locator('.jobs-howto .sidenote__title').first();
        const styled = await title.evaluate((t) => ({
            fontSize: getComputedStyle(t).fontSize,
            parentFontSize: getComputedStyle(t.parentElement).fontSize,
            margin: getComputedStyle(t).margin,
            marker: getComputedStyle(t, '::before').content,
        }));
        expect(styled.fontSize, 'the heading must inherit the note\'s size, not h3\'s')
            .toBe(styled.parentFontSize);
        expect(styled.margin, 'the h1–h4 margin must be reset here').toBe('0px');
        expect(styled.marker, 'the h3::before marker has no place in a summary').toBe('none');
        // Two snippets live in that box (posting + permanent slot); the first
        // stands for both — they open and close with the same <details>.
        await expect(page.locator('.jobs-snippet').first()).toBeHidden();
        await expect(page.locator('#aufhaengen a[href*="github.com"]')).toBeHidden();

        // Clicking a summary reveals its body.
        await folds.nth(1).locator('summary').click();
        await expect(folds.nth(1)).toHaveAttribute('open', '');
        await expect(page.getByText('Nichts, was nach dem AGG diskriminiert.')).toBeVisible();

        // The invite note's CTA jumps to #aufhaengen. A browser opens a closed
        // <details> only when the fragment names a node INSIDE it, and this one
        // names the section that contains the fold — so jobs.js opens it by
        // hand. The visitor must not land on a shut box.
        await expect(folds.nth(0)).not.toHaveAttribute('open', '');
        await page.locator('#jobs-invite .job-panel__action').click();
        await expect(folds.nth(0)).toHaveAttribute('open', '');
        await expect(page.locator('.jobs-snippet').first()).toBeVisible();

        // ...and the click must leave :target set, which is the page's only
        // visual "you have arrived here" (style.css: section:target > h2).
        // main.js used to preventDefault every in-page anchor and re-do the
        // jump with pushState — and pushState does not update :target, so the
        // underline appeared for people who pasted a URL and never for people
        // who clicked (#54). Read the computed style, not the class list: the
        // rule is what the visitor actually sees.
        await expect.poll(
            () => page.evaluate(() => document.querySelector(':target')?.id ?? null),
            { message: ':target was lost — is an in-page anchor being preventDefault-ed again?' }
        ).toBe('aufhaengen');
        await expect(page.locator('#aufhaengen > h2')).toHaveCSS('text-decoration-line', 'underline');

        // The section anchor shares the section it points at, not the one the
        // address bar happened to hold when the handler ran. Without
        // preventDefault, location.href is still the OLD url inside the click
        // handler — reading it there would share the previous section. Spy on
        // the API instead of opening a native sheet, which would block the run.
        await page.evaluate(() => {
            window.__shared = null;
            navigator.share = (p) => { window.__shared = p; return Promise.resolve(); };
        });
        await page.goto('/pinnwand.html#zettel');
        await page.evaluate(() => {
            window.__shared = null;
            navigator.share = (p) => { window.__shared = p; return Promise.resolve(); };
        });
        await page.locator('#aufhaengen > h2 > a.section-anchor').click();
        await expect.poll(
            () => page.evaluate(() => window.__shared?.url ?? null),
            { message: 'the section anchor shared nothing' }
        ).toMatch(/#aufhaengen$/);
    });
});

test.describe('Raum nutzen page', () => {
    test('loads with title, structured data, and a collapsible room-rental note', async ({ page }) => {
        await page.goto('/raum-nutzen.html');
        await expect(page).toHaveTitle(/Raum nutzen/);
        await expect(page.locator('#show-map-btn')).toBeVisible();
        await expect(page.locator('.back-link a')).toBeVisible();

        // Second copy of the OSM embed — hardened like the home page's, and it
        // has to stay that way independently of it.
        const frame = page.locator('#osm-map');
        expect(await frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
        expect(await frame.getAttribute('referrerpolicy')).toBe('no-referrer');

        const jsonLd = await page.locator('script[type="application/ld+json"]').textContent();
        const data = JSON.parse(jsonLd);
        expect(data['@type']).toBe('EventVenue');

        // The de-emphasised room-rental note is a <details>, collapsed by default;
        // its mailto CTA only becomes reachable once the summary is expanded.
        const rentFold = page.locator('details.sidenote');
        const rentMail = rentFold.locator('a[href^="mailto:"][href*="Raumanfrage"]');
        await expect(rentMail).toBeHidden();
        await rentFold.locator('summary').click();
        await expect(rentMail).toBeVisible();
    });
});

test.describe('Impressum page', () => {
    test('loads with title and back link', async ({ page }) => {
        await page.goto('/impressum-datenschutz.html');
        await expect(page).toHaveTitle(/Impressum/);
        await expect(page.locator('.back-link a, a[href="index.html"]').first()).toBeVisible();
    });
});

test.describe('Danke page', () => {
    test('loads with title, noindex, correct content and back link', async ({ page }) => {
        await page.goto('/dankedankedanke.html');
        await expect(page).toHaveTitle(/Danke/);
        await expect(page.locator('h1')).toContainText('DANKE');

        // noindex (SEO)
        const robots = await page.locator('meta[name="robots"]').getAttribute('content');
        expect(robots).toContain('noindex');

        // No "Spende" in visible content (legal requirement)
        const mainText = await page.locator('main').textContent();
        expect(mainText).not.toContain('Spende');

        await expect(page.locator('.back-link a')).toBeVisible();
    });
});

// ─── Design – monochrome plain-text theme ────────────────────────────────────

test.describe('Theme: ink text, green markers', () => {
    test('dark background, monospace font, no inline styles, green markers on ink text', async ({ page }) => {
        // The fixture puts an event preview on the homepage and cards on
        // /events.html — the dates are the markers under test.
        await useEventsFixture(page);
        await page.goto('/');

        // Markers are green, text is ink. The colours are read out of the
        // tokens, never written down here, so repainting a token repaints
        // the assertion with it.
        const tokenColor = (name) => page.evaluate((n) => {
            const probe = document.createElement('span');
            probe.style.color = `var(${n})`;
            document.body.appendChild(probe);
            const c = getComputedStyle(probe).color;
            probe.remove();
            return c;
        }, name);
        const colorOf = (sel, pseudo = null) => page.evaluate(([s, p]) =>
            getComputedStyle(document.querySelector(s), p).color, [sel, pseudo]);
        const accent = await tokenColor('--accent');
        const inkMax = await tokenColor('--ink-max');
        expect(accent).not.toBe(inkMax);
        await expect(page.locator('.event-preview__date').first()).toBeVisible();
        expect(await colorOf('.panel > h2:first-child', '::before'), 'panel bracket').toBe(accent);
        expect(await colorOf('.panel > h2:first-child'), 'panel title text').toBe(inkMax);
        expect(await colorOf('.event-preview__date'), 'preview date').toBe(accent);

        await page.goto('/events.html');
        await expect(page.locator('.event-card').first()).toBeVisible();
        expect(await page.evaluate(() => getComputedStyle(document.querySelector('h1')).borderBottomColor), 'h1 rule').toBe(accent);
        expect(await colorOf('.events-month__title', '::before'), 'month bracket').toBe(accent);
        expect(await colorOf('.event-card__day'), 'card day').toBe(accent);
        expect(await colorOf('.event-card__title'), 'card title text').toBe(inkMax);

        await page.goto('/');

        // Dark background
        const bgColor = await page.evaluate(() =>
            window.getComputedStyle(document.body).backgroundColor
        );
        const [r, g, b] = bgColor.match(/\d+/g).map(Number);
        expect(r + g + b).toBeLessThan(60);

        // Monospace font
        const fontFamily = await page.evaluate(() =>
            window.getComputedStyle(document.body).fontFamily
        );
        const isMonospace =
            fontFamily.toLowerCase().includes('monospace') ||
            fontFamily.toLowerCase().includes('courier') ||
            fontFamily.toLowerCase().includes('menlo') ||
            fontFamily.toLowerCase().includes('consolas');
        expect(isMonospace).toBe(true);

        // No inline styles on key elements
        const donateP = page.locator('#support .text-center');
        await expect(donateP).toBeVisible();
        expect(await donateP.getAttribute('style')).toBeFalsy();
    });
});

// ─── Event details: fold, deep link, own page, kiosk density ────────────────

test.describe('Event details', () => {
    const LONG = 'Erster Absatz mit genug Text, dass der Teaser bei zweihundert Zeichen '
        + 'abgeschnitten werden muss und der Rest hinter dem Aufklapper verschwindet, '
        + 'so wie es die echten Beschreibungen aus dem Kalender tun.\n\n'
        + 'Zweiter Absatz: Vortrag 20:30 bis 21:15, danach Fragen.\n\n#talk #hardware';

    test('a cancelled event reads as cancelled on /events, the homepage and the wall', async ({ page }) => {
        // The owner cancels by renaming ("CANCELED: …" — see events-core). The
        // lists show the title WITHOUT the marker, struck through and labelled;
        // the kiosk must not mark it as running even while its slot is on.
        const NOW = new Date('2026-09-01T19:30:00');
        const DAY = '2026-09-01';
        const ev = (o) => ({
            subtitle: '', description: '', location: '', endDate: o.date,
            tags: [], type: '', source: 'bitcircus101', uid: o.title, ...o,
        });
        const data = {
            lastSync: NOW.toISOString(),
            sources: [],
            events: [
                // both are on at NOW (19:30): only the real one may show as running.
                // The cancelled one is a linkup: that type underlines its title,
                // and the strike-through has to win that cascade (it lost once).
                ev({ title: 'CANCELED: Lötabend', date: DAY, time: '19:00', endTime: '22:00', type: 'linkup' }),
                ev({ title: 'Linkup', date: DAY, time: '18:00', endTime: '21:00', type: 'workshop' }),
            ],
        };
        await page.clock.install({ time: NOW });
        await useEventsFixture(page, data);

        for (const [url, cancelled, title] of [
            ['/events.html', '.event-card--cancelled', '.event-card__title'],
            ['/', '.event-preview--cancelled', '.event-preview__title'],
            ['/kiosk/?rows=12', '.kiosk-ev--cancelled', '.kiosk-ev__title'],
        ]) {
            await page.goto(url);
            const card = page.locator(cancelled);
            await expect(card, `${url}: exactly one cancelled entry`).toHaveCount(1);
            const t = card.locator(title);
            await expect(t).toContainText('Lötabend');
            await expect(t).not.toContainText(/CANCELED/i);
            // the badge sits in the title on /events and the wall, in the time
            // cell on the homepage row — the entry carries it either way
            await expect(card).toContainText('abgesagt');
            expect(await t.evaluate((el) => getComputedStyle(el).textDecorationLine), `${url}: struck through`)
                .toContain('line-through');
            // the other entry is untouched
            await expect(page.locator(title).filter({ hasText: 'Linkup' })).not.toContainText('abgesagt');
        }
        await expect(page.locator('.kiosk-ev--cancelled.kiosk-ev--now'), 'no running dot on a cancelled event').toHaveCount(0);
        await expect(page.locator('.kiosk-ev--now'), 'the real one still runs').toHaveCount(1);
    });

    test('a long description folds behind [mehr] and unfolds in place', async ({ page }) => {
        const data = buildEventsData();
        data.events[0].description = LONG;
        await useEventsFixture(page, data);
        await page.goto('/events.html');

        const card = page.locator('.event-card').first();
        const fold = card.locator('details.event-card__more');
        await expect(fold).toHaveCount(1);
        await expect(fold).not.toHaveAttribute('open', '');
        await expect(card.locator('.event-card__teaser')).toBeVisible();
        await expect(card.locator('.event-card__teaser')).toContainText('…');
        await expect(card.locator('.event-card__desc--full')).toBeHidden();

        await fold.locator('summary').click();
        await expect(fold).toHaveAttribute('open', '');
        await expect(card.locator('.event-card__teaser')).toBeHidden();
        const full = card.locator('.event-card__desc--full');
        await expect(full).toBeVisible();
        await expect(full).toContainText('Zweiter Absatz');
        // Paragraphs survive (data carries "\n\n", CSS renders it), the trailing
        // hashtag line is the tag source, not prose — chips show it, the text not.
        expect(await full.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('pre-line');
        await expect(full).not.toContainText('#talk');

        await fold.locator('summary').click();
        await expect(fold).not.toHaveAttribute('open', '');
        await expect(card.locator('.event-card__teaser')).toBeVisible();

        // A short description needs no fold at all.
        const second = page.locator('.event-card').nth(1);
        await expect(second.locator('details.event-card__more')).toHaveCount(0);
    });

    test('a #ev- permalink into a later month lands on an open, unfolded card', async ({ page }) => {
        const data = buildEventsData();
        const target = data.events[3]; // +40d: always a later month group
        target.description = LONG;
        // Months unfold until six cards show (events.js OPEN_MIN): six more in
        // the first days keep the target's month folded, which is what the
        // anchor has to undo.
        const day = (n) => {
            const d = new Date(Date.now() + n * 86400000);
            return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
        };
        for (let n = 1; n <= 6; n++) {
            data.events.push({ ...data.events[1], title: `Vorab ${n}`, uid: `fixture-early-${n}`, date: day(n), endDate: day(n) });
        }
        await useEventsFixture(page, data);
        const anchor = `ev-${target.date}-monatstreffen-orga`;
        await page.goto('/events.html');
        await expect(page.locator('.events-month').filter({ has: page.locator(`#${anchor}`) }),
            'the premise: without the anchor the month starts folded').not.toHaveAttribute('open', '');
        await page.goto('about:blank');
        await page.goto(`/events.html#${anchor}`);

        const card = page.locator(`#${anchor}`);
        await expect(card).toBeInViewport();
        await expect(page.locator('.events-month').filter({ has: card })).toHaveAttribute('open', '');
        await expect(card.locator('details.event-card__more')).toHaveAttribute('open', '');
        await expect(card.locator('.event-card__desc--full')).toBeVisible();
    });

    test('a #ev- permalink scrolls once, not again on every re-render', async ({ page }) => {
        const data = buildEventsData();
        const target = data.events[3];
        await useEventsFixture(page, data);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const anchor = `ev-${target.date}-monatstreffen-orga`;
        await page.goto(`/events.html#${anchor}`);
        const card = page.locator(`#${anchor}`);
        await expect(card).toBeInViewport();

        await page.evaluate(() => window.scrollTo(0, 0));
        await expect(card, 'the premise: from the top the card is off screen').not.toBeInViewport();
        // a query every card matches: the list re-renders and keeps the target
        await page.locator('.events-toolbar input[type="search"]').fill('e');
        await expect(page).toHaveURL(/q=e/);
        await expect(card).toBeAttached();
        await expect(card).not.toBeInViewport();
    });

    test('the link button does not make the next re-render scroll to its card', async ({ page }) => {
        const data = buildEventsData();
        const target = data.events[3];
        await useEventsFixture(page, data);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.goto('/events.html');
        const anchor = `ev-${target.date}-monatstreffen-orga`;
        const card = page.locator(`#${anchor}`);
        await card.locator('.event-action--link').dispatchEvent('click');
        await expect(page).toHaveURL(new RegExp(`#${anchor}$`));

        await page.evaluate(() => window.scrollTo(0, 0));
        await page.locator('.events-toolbar input[type="search"]').fill('e');
        await expect(page).toHaveURL(/q=e/);
        await expect(card).toBeAttached();
        await expect(card).not.toBeInViewport();
    });

    test('months unfold until six cards show, and a card names its time window', async ({ page }) => {
        // Thursday 29 Oct, one card left in October: the current month alone
        // left that single card in view and folded the next weeks away.
        await page.clock.install({ time: new Date('2026-10-29T10:00:00') });
        const card = (date, n, extra = {}) => ({
            title: `Termin ${n}`, subtitle: '', description: '', location: '', date, time: '20:00',
            endDate: date, endTime: '22:00', tags: ['#meetup'], type: '', source: 'bitcircus101',
            uid: `unfold-${n}`, ...extra,
        });
        const data = buildEventsData();
        data.events = [
            card('2026-10-30', 1),
            ...['03', '06', '10', '13', '20', '27'].map((d, i) => card(`2026-11-${d}`, i + 2)),
            card('2026-12-04', 8),
            card('2026-12-11', 9, { time: '', endTime: '' }),
        ];
        await useEventsFixture(page, data);
        await page.goto('/events.html');

        const months = page.locator('.events-month');
        await expect(months).toHaveCount(3);
        await expect(months.nth(0)).toHaveAttribute('open', '');
        await expect(months.nth(1), 'one card so far — keep unfolding').toHaveAttribute('open', '');
        await expect(months.nth(2), 'seven cards show — the rest stays folded').not.toHaveAttribute('open', '');
        // the window, not just the start; an all-day event says so
        await expect(page.locator('.event-card', { hasText: 'Termin 1' }).locator('.event-card__time')).toHaveText('20:00–22:00');
        await expect(page.locator('.event-card', { hasText: 'Termin 9' }).locator('.event-card__time')).toHaveText('ganztägig');
    });

    test('an event shows while it runs, on /events and the homepage, and goes when it ends', async ({ page }) => {
        // 20:30: the 19:00–22:00 evening runs, the 17:00–19:00 one is over, the
        // all-day one lasts the day. The hourly sync used to drop an event at
        // its first run past the start; the pages filter by the same rule
        // as the sync now (events-core isOver).
        await page.clock.install({ time: new Date('2026-10-27T20:30:00') });
        const card = (title, date, time, endTime, extra = {}) => ({
            title, subtitle: '', description: '', location: '', date, time, endDate: date, endTime,
            tags: ['#meetup'], type: '', source: 'bitcircus101', uid: `run-${title}`, ...extra,
        });
        const data = buildEventsData();
        data.events = [
            card('Schon vorbei', '2026-10-27', '17:00', '19:00'),
            card('Läuft gerade', '2026-10-27', '19:00', '22:00', { id: 'aa11bb22cc33', page: true }),
            card('Ganztags heute', '2026-10-27', '', ''),
            card('Morgen', '2026-10-28', '19:00', '22:00'),
            card('Übermorgen', '2026-10-29', '19:00', '22:00'),
        ];
        await useEventsFixture(page, data);

        // /events: the word before the time — "läuft" with the green dot
        await page.goto('/events.html');
        await expect(page.locator('.event-card__title')).toHaveText([/Ganztags heute/, /Läuft gerade/, /Morgen/, /Übermorgen/]);
        const word = (title) => page.locator('.event-card', { hasText: title }).locator('.event-card__word');
        await expect(word('Läuft gerade')).toHaveText('läuft');
        await expect(word('Läuft gerade')).toHaveClass(/event-card__word--now/);
        await expect(word('Ganztags heute')).toHaveText('heute');
        await expect(word('Morgen')).toHaveText('morgen');
        await expect(word('Übermorgen')).toHaveCount(0);

        // homepage: the same three, word and window in the time cell, and a
        // row with a page of its own links there
        await page.goto('/');
        const rows = page.locator('#next-events-list .event-preview');
        await expect(rows.locator('.event-preview__title')).toHaveText([/Ganztags heute/, /Läuft gerade/, /Morgen/]);
        await expect(rows.locator('.event-preview__time')).toHaveText(['heute', 'läuft 19:00–22:00', 'morgen 19:00–22:00']);
        await expect(rows.nth(1).locator('.event-preview__word--now')).toHaveCount(1);
        await expect(rows.nth(1)).toHaveAttribute('href', 'e/aa11bb22cc33/');
        await expect(rows.nth(0)).toHaveAttribute('href', 'events.html');
    });

    test('a series carries its text and rhythm once: its later dates and a cancelled one are one line', async ({ page }) => {
        await page.clock.install({ time: new Date('2026-09-01T10:00:00') });
        const weekly = (day, extra = {}) => ({
            title: 'Spieleabend', subtitle: '', description: 'Brettspiele, Kartenspiele, Puzzles.',
            location: 'Dorotheenstraße 101', date: `2026-09-${day}`, time: '19:00', endDate: `2026-09-${day}`,
            endTime: '22:00', tags: ['#spieletreff'], type: 'special', source: 'bitcircus101',
            uid: 'weekly@x', recurring: true, id: `weekly${day}`, page: true, ...extra,
        });
        const data = buildEventsData();
        data.events = [
            weekly('01', { title: 'ABGESAGT: Spieleabend' }),
            weekly('08'),
            weekly('15', { eventUrl: 'https://spiele.example/abend' }),
            weekly('22', { title: 'CANCELED: Spieleabend' }),
            // a one-off with an external page and no page of its own
            { ...weekly('10'), title: 'Einmalig', uid: 'once@x', recurring: false, page: false, eventUrl: 'https://extern.example/x' },
        ];
        await useEventsFixture(page, data);
        await page.goto('/events.html');

        const card = (day) => page.locator(`.event-card[id^="ev-2026-09-${day}-"]`);
        const pills = (day) => card(day).locator('.event-action');
        await expect(page.locator('.event-card')).toHaveCount(5);

        // A cancelled date is short even as the first one; the first real date
        // carries the text — and the series' rhythm, once.
        await expect(card('01')).toHaveClass(/event-card--repeat/);
        await expect(card('01').locator('.event-card__desc')).toHaveCount(0);
        await expect(card('08')).not.toHaveClass(/event-card--repeat/);
        await expect(card('08').locator('.event-card__desc')).toHaveCount(1);
        await expect(page.locator('.event-card__rhythm')).toHaveText(['jeden Dienstag']);
        await expect(card('08').locator('.event-card__rhythm')).toHaveCount(1);
        await expect(card('08').locator('.event-card__location')).toHaveCount(1);
        await expect(card('08').locator('.event-tag')).toHaveCount(1);
        await expect(pills('08')).toHaveText(['← link', '→ details', '→ kalender', '○ karte']);

        // A later date: title, time and one way to the details — its page.
        await expect(card('15')).toHaveClass(/event-card--repeat/);
        await expect(card('15').locator('.event-card__title')).toHaveText('Spieleabend');
        await expect(card('15').locator('.event-card__time')).toHaveText('19:00–22:00');
        await expect(card('15').locator('.event-card__desc, .event-card__location, .event-tag')).toHaveCount(0);
        await expect(pills('15')).toHaveText(['← link', '→ details']);

        // A cancelled later date is short too, and still reads as cancelled.
        await expect(card('22')).toHaveClass(/event-card--repeat/);
        await expect(card('22')).toHaveClass(/event-card--cancelled/);
        await expect(card('22').locator('.event-card__title')).toContainText('abgesagt');

        // An external page is "extern" — "← link" copies the card's own permalink.
        await expect(card('10')).not.toHaveClass(/event-card--repeat/);
        await expect(pills('10')).toHaveText(['← link', '→ extern', '○ karte']);

        await expectHitZones(page, [['.event-card--repeat .event-action', 44, 44]]);

        // A permalink to a later date lands on it.
        await page.goto('about:blank');
        await page.goto('/events.html#ev-2026-09-15-spieleabend');
        await expect(card('15')).toBeInViewport();
    });

    test('a permalink into a friend\'s calendar switches it on and drops the filters; a dead one changes nothing', async ({ page }) => {
        const data = buildEventsData();
        const target = data.events[2]; // Datenburg: off by default
        await useEventsFixture(page, data);
        const anchor = `ev-${target.date}-offener-abend-datenburg`;
        // The common case: the "← link" button copies a query-free permalink
        await page.goto(`/events.html#${anchor}`);
        await expect(page.locator(`#${anchor}`)).toHaveCount(1);
        await expect(page.locator('#events-src-datenburg')).toBeChecked();
        await expect(page).toHaveURL(/[?&]mit=datenburg/);
        // With a filter in the URL both go: the anchor wins over everything
        await page.goto(`/events.html?tags=hardware#${anchor}`);
        await expect(page.locator(`#${anchor}`)).toHaveCount(1);
        await expect(page.locator('#events-src-datenburg')).toBeChecked();
        await expect(page).not.toHaveURL(/[?&]tags=/);
        // An expired permalink has nothing to land on: the default view stays
        await page.goto('/events.html#ev-2020-01-01-laengst-vorbei');
        await expect(page.locator('.event-card')).toHaveCount(5);
        await expect(page.locator('#events-src-datenburg')).not.toBeChecked();
        await expect(page).not.toHaveURL(/[?&]mit=/);
    });

    test('data from before the relation field shows everything — no friends row, no badges', async ({ page }) => {
        const data = buildEventsData();
        for (const s of data.sources) delete s.relation;
        for (const s of Object.values(data.feeds.sources)) delete s.relation;
        await useEventsFixture(page, data);
        await page.goto('/events.html?mit=datenburg');
        await expect(page.locator('.event-card')).toHaveCount(7);
        await expect(page.locator('.events-toolbar__sources')).toBeHidden();
        await expect(page.locator('.event-card__origin')).toHaveCount(0);
        await expect(page).toHaveURL(/\/events\.html$/);
    });

    test('only cards from sources with pages link to their own page, and it exists', async ({ page }) => {
        const data = buildEventsData();
        // A partner source flagged `pages` marks its cards; that, not the
        // source name, earns the pill.
        data.events[4].page = true;
        await useEventsFixture(page, data);
        await page.goto('/events.html?mit=datenburg');
        await expect(page.locator('.event-card').first()).toBeVisible();

        const own = page.locator(`#ev-${data.events[0].date}-hardware-hackingabend .event-action--details`);
        await expect(own).toHaveAttribute('href', `e/${data.events[0].id}/`);
        const foreign = page.locator(`#ev-${data.events[2].date}-offener-abend-datenburg`);
        // Attached, not visible: the card sits 9 days out, which from the 22nd
        // on lands in next month's group — folded by default. Visibility is not
        // what this test is about, and it made the deploy red by calendar.
        await expect(foreign).toHaveCount(1);
        await expect(foreign.locator('.event-action--details')).toHaveCount(0);
        await expect(page.locator(`#ev-${data.events[4].date}-datenburg-werkstatt .event-action--details`))
            .toHaveAttribute('href', `e/${data.events[4].id}/`);

        // The page globalSetup generated from the same fixture: full chrome,
        // rebased asset paths, the description as paragraphs.
        await own.click();
        await expect(page).toHaveURL(new RegExp(`/e/${data.events[0].id}/$`));
        await expect(page.locator('h1')).toContainText('Hardware Hackingabend');
        // The nav list is folded behind the menu button on a phone, so assert
        // the chrome is there and wired (links rebased), not that it is open.
        await expect(page.locator('header')).toBeVisible();
        await expect(page.locator('header .nav__links a[href="../../events.html"]')).toHaveCount(1);
        // A nested directory index used to normalize to "index.html" and light
        // up the homepage's "/wir" link as the current page.
        await expect(page.locator('header .nav__links a[aria-current]')).toHaveCount(0);
        await expect(page.locator('footer')).toBeVisible();
        const css = await page.locator('link[rel="stylesheet"]').getAttribute('href');
        expect(css).toMatch(/^\.\.\/\.\.\/style\.css/);
        await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
            'href', `https://bitcircus101.de/e/${data.events[0].id}/`
        );
        await expect(page.locator('a[href="event.ics"]')).toHaveCount(1);

        // A past entry keeps its address, but the page says only whether it
        // took place: no title, no description, no ics, out of the index.
        await page.goto(`/e/${PAST_EVENT_ID}/`);
        await expect(page.locator('h1')).toContainText('Termin vom');
        await expect(page.locator('main')).toContainText('Dieser Termin hat stattgefunden.');
        await expect(page.locator('main')).not.toContainText('Lötabend');
        await expect(page.locator('main')).not.toContainText('Erster Absatz');
        await expect(page.locator('a[href="event.ics"]')).toHaveCount(0);
        await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex, follow');
    });

    test('kiosk info=full shows the whole description, info=short one line', async ({ page }) => {
        // Gate on what the CSS sets (the clamp), never on font metrics.
        const data = buildEventsData();
        data.events[0].description = LONG;
        await useEventsFixture(page, data);

        await page.goto('/kiosk/?info=full');
        const desc = page.locator('.kiosk-ev__desc').first();
        await expect(desc).toBeVisible();
        expect(await desc.evaluate((el) => getComputedStyle(el).webkitLineClamp)).toBe('none');

        await page.goto('/kiosk/?info=short');
        await expect(page.locator('.kiosk-ev__desc').first()).toBeVisible();
        expect(await page.locator('.kiosk-ev__desc').first()
            .evaluate((el) => getComputedStyle(el).webkitLineClamp)).toBe('1');
    });

    test('kiosk names the short address of each event that has a page, unless info=off', async ({ page }) => {
        const data = buildEventsData();
        data.events[1].source = 'Datenburg e.V.';   // partner without pages
        delete data.events[1].page;
        data.events[2].page = true;                  // partner with pages
        await useEventsFixture(page, data);
        const url = (title) => page.locator('.kiosk-ev').filter({ hasText: title }).locator('.kiosk-ev__url');

        await page.goto('/kiosk/?info=short&rows=12');
        await expect(url('Hardware Hackingabend')).toHaveText(`bitcircus101.de/e/${data.events[0].id}`);
        await expect(url('Offener Abend Datenburg')).toHaveText(`bitcircus101.de/e/${data.events[2].id}`);
        await expect(page.locator('.kiosk-ev').filter({ hasText: 'Lötworkshop' })).toHaveCount(1);
        await expect(url('Lötworkshop')).toHaveCount(0);

        await page.goto('/kiosk/?info=off&rows=12');
        await expect(page.locator('.kiosk-ev').first()).toBeVisible();
        await expect(page.locator('.kiosk-ev__url')).toHaveCount(0);
    });
});

// ─── Calendar page ───────────────────────────────────────────────────────────

test.describe('Calendar page', () => {
    test('the ⧉ button appears with JavaScript and copies the address beside it', async ({ page, context }) => {
        // globalSetup built /calendar/ from the fixture and the real calendars/.
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        await page.goto('/calendar/');
        const line = page.locator('.calendar-feed__line').first();
        const btn = line.locator('button[data-copy]');
        await expect(btn).toBeVisible();
        const shown = (await line.locator('.calendar-feed__url').textContent()).trim();
        // Two clicks: the second lands while "✓" shows and must not make it the label.
        await btn.dblclick();
        await expect(btn).toHaveText('✓');
        await expect(page.locator('#copy-status')).toHaveText('Adresse kopiert');
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(shown);
        await expect(btn).toHaveText('⧉', { timeout: 3000 });
    });
});

// ─── Status page ─────────────────────────────────────────────────────────────

test.describe('Status page', () => {
    test('bars from the fixture, click opens the detail, keyboard walks the row, pulse hidden without data', async ({ page }) => {
        // globalSetup built status-data.json from the same archive as e/ and
        // the event pages: past linkups a week apart (one cancelled), one old enough
        // for a squashed month bucket, and the fixture's future cards as
        // "geplant". Every row shares the same buckets, so every row has bars.
        await page.goto('/status.html');
        const linkupBars = page.locator('#status-bars-linkup .status-bar');
        await expect(linkupBars.first()).toBeVisible();
        expect(await linkupBars.count()).toBeGreaterThan(5);
        for (const key of ['workshop', 'special']) {
            expect(await page.locator(`#status-bars-${key} .status-bar`).count()).toBe(await linkupBars.count());
        }
        // aria-busy is in the markup (height reservation from the first paint)
        // and gone once the bars are in; every bar carries a glyph, not colour alone.
        await expect(page.locator('#status-bars-linkup')).not.toHaveAttribute('aria-busy', /.*/);
        expect(await page.locator('#status-bars-linkup .status-bar .status-bar__glyph').count()).toBe(await linkupBars.count());
        // A clipped bucket keeps "…" in its tooltip but not in what a screen
        // reader announces (the date range in the label says where it stops).
        expect(await page.locator('.status-bar[title*="…"]').count()).toBeGreaterThan(0);
        expect(await page.locator('.status-bar[aria-label*="…"]').count()).toBe(0);
        await expect(page.locator('#status-headline')).toHaveClass(/status-headline--degraded/);
        await expect(page.locator('#status-headline .status-headline__text')).toHaveText(/\d+ von \d+ Terminen abgesagt/);

        // The cancelled fixture linkup: exactly one such bar; its click opens the
        // detail with the state word — no title, no link (privacy: status-data
        // carries only whether an event took place).
        const cancelled = page.locator('#status-bars-linkup .status-bar--cancelled');
        await expect(cancelled).toHaveCount(1);
        await cancelled.click();
        const detail = page.locator('#status-detail-linkup');
        await expect(detail).toBeVisible();
        await expect(detail).toContainText('abgesagt');
        await expect(detail).not.toContainText('Fixture');
        await expect(detail.locator('a[href^="e/"]')).toHaveCount(0);
        await expect(cancelled).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('#status-readout-linkup')).toContainText('abgesagt');

        // Keyboard: ArrowRight moves the focus to the next bar, Enter opens
        // that bucket, Escape closes and clears the selection.
        await cancelled.focus();
        const focusedKey = () => page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-key'));
        const before = await focusedKey();
        await page.keyboard.press('ArrowRight');
        expect(await focusedKey()).not.toBe(before);
        await page.keyboard.press('Enter');
        await expect(detail).toBeVisible();
        await expect(detail).not.toContainText('abgesagt');
        await page.keyboard.press('Escape');
        await expect(detail).toBeHidden();
        await expect(page.locator('#status-bars-linkup .status-bar[aria-pressed="true"]')).toHaveCount(0);

        // The incident list dates the cancelled one by series only; the 400-day-old
        // linkup sits in a squashed month bucket whose detail zooms into weeks.
        await expect(page.locator('#status-incidents .status-incident')).toHaveCount(1);
        await expect(page.locator('#status-incidents')).toContainText('Linkup');
        await expect(page.locator('#status-incidents')).not.toContainText('Fixture');
        const squashed = page.locator('#status-bars-linkup .status-bar--happened[data-key^="m:"]');
        await expect(squashed).toHaveCount(1);
        await squashed.click();
        await expect(detail).toContainText('stattgefunden');
        expect(await detail.locator('.status-bars--zoom .status-bar').count()).toBeGreaterThan(3);

        // Back to the plain row: the close button sits in the detail's head,
        // and a second click on the chosen bar closes it too, focus on the bar.
        await detail.locator('.status-detail__close').click();
        await expect(detail).toBeHidden();
        await expect(page.locator('#status-bars-linkup .status-bar[aria-pressed="true"]')).toHaveCount(0);
        // …and the focus is back on the bar that opened it, not on <body>.
        expect(await focusedKey()).toBe(await squashed.getAttribute('data-key'));
        await squashed.click();
        await expect(detail).toBeVisible();
        await squashed.click();
        await expect(detail).toBeHidden();
        expect(await focusedKey()).toBe(await squashed.getAttribute('data-key'));

        // After all those opens, one Escape still closes exactly once: every
        // close sets `hidden`, and a stacked keydown handler would set it again.
        await squashed.click();
        await expect(detail).toBeVisible();
        await detail.evaluate((el) => {
            window.__hiddenSets = 0;
            new MutationObserver((recs) => {
                window.__hiddenSets += recs.filter((r) => r.attributeName === 'hidden').length;
            }).observe(el, { attributes: true });
        });
        await detail.locator('.status-detail__close').focus();
        await page.keyboard.press('Escape');
        await expect(detail).toBeHidden();
        expect(await page.evaluate(() => window.__hiddenSets)).toBe(1);

        // The row runs on into the scheduled weeks, so "heute" is a marker on
        // the current bucket (▲ + aria-current), not the right edge.
        const today = page.locator('#status-bars-linkup .status-bar--today');
        await expect(today).toHaveCount(1);
        await expect(today).toHaveAttribute('aria-current', 'date');
        await expect(today).toHaveAttribute('aria-label', /heute$/);
        await expect(page.locator('#linkup .status-bars__axis')).toContainText('später');

        // The seed finanz.json carries no pulse: the panel renders nothing.
        await expect(page.locator('#status-pulse')).toBeHidden();
    });

    test('is reachable from the events page and from the homepage', async ({ page }) => {
        // Next to the sync box: freshness is one question, whether the dates
        // held is the other. Static markup, not part of its 30s re-render.
        await page.goto('/events.html');
        const fromEvents = page.locator('.events-status-link a[href="status.html"]');
        await expect(fromEvents).toBeVisible();
        await expect(fromEvents).toContainText('verlauf');

        // The homepage brag, stamped by scripts/build-status-data.mjs. A plain
        // checkout carries the fallback; both read "status: … →".
        await page.goto('/index.html');
        const fromHome = page.locator('#next-events a[href="status.html"]');
        await expect(fromHome).toBeVisible();
        await expect(fromHome).toHaveText(/^status: .+ →$/);
    });

    test('a render bug stays a loud error instead of posing as an outage', async ({ page }) => {
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));
        await page.route('**/status-data.json', (route) => route.fulfill({ json: { series: [null], events: [] } }));
        await page.goto('/status.html');
        await expect.poll(() => errors.length).toBeGreaterThan(0);
        await expect(page.locator('#status-headline')).not.toContainText('nicht verfügbar');
    });

    test('pulse with data: one bar per month, a tendency word per bar, no figure anywhere', async ({ page }) => {
        // Served through page.route so the assertions cannot pass on an absent
        // element (the pulse is opt-in and the seed has none).
        await page.route('**/finanz.json', async (route) => {
            const res = await route.fetch();
            const data = await res.json();
            data.pulse = { updated: '2026-09-01', start: '2025-05', levels: [1, 3, 3, 5, 4, 6, 5, 7, 2, 2, 4, 5] };
            await route.fulfill({ response: res, json: data });
        });
        // A fixed today makes the bar count exact: Mai 25 … Sep 26, one per month.
        await page.clock.install({ time: new Date('2026-09-15T12:00:00') });
        await page.goto('/status.html');
        const pulse = page.locator('#status-pulse');
        await expect(pulse).toBeVisible();
        const bars = pulse.locator('#status-bars-pulse .status-bar');
        await expect(bars).toHaveCount(17);
        // Every bar says where it points, never how high: a bucket label and a
        // tendency word, nothing else.
        const labels = await bars.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
        for (const label of labels) {
            expect(label).toMatch(/^(?:[A-Za-zäöü]{3} \d{2}|Q[1-4] \d{2}|\d{4}|vor \d{4}) · (?:Tendenz (?:steigend|fallend|gleich) [▲▼▬]|Beginn der Aufzeichnung|keine Angabe)(?: · heute)?$/u);
        }
        expect(labels.some((l) => /steigend/.test(l))).toBe(true);
        expect(labels.some((l) => /fallend/.test(l))).toBe(true);

        // Open a bar so the detail is in the DOM, then read the whole panel with
        // the date labels removed: what is left has no digit, no €, no %.
        await bars.nth(3).click();
        await expect(pulse.locator('#status-detail-pulse')).toBeVisible();
        const text = await pulse.evaluate((el) => {
            const clone = el.cloneNode(true);
            clone.querySelectorAll('.status-label').forEach((n) => n.remove());
            return clone.textContent;
        });
        expect(text).toMatch(/^[^\d€%]*$/);
        expect(text).toMatch(/Tendenz|Beginn/);
    });
});

// ─── No Console Errors ───────────────────────────────────────────────────────

test.describe('No JavaScript errors', () => {
    // Generated by tests/global-setup.js from the events fixture (id = hash of
    // the uid, so it is the same in every run).
    const FIXTURE_EVENT_ID = buildEventsData().events[0].id;
    const pages = [
        ['/', 'Home'],
        ['/events.html', 'Events'],
        [`/e/${FIXTURE_EVENT_ID}/`, 'Event detail'],
        [`/e/${PAST_EVENT_ID}/`, 'Past event stub'],
        ['/calendar/', 'Calendar'],
        ['/support.html', 'Support'],
        ['/pinnwand.html', 'Pinnwand'],
        ['/raum-nutzen.html', 'Raum nutzen'],
        ['/impressum-datenschutz.html', 'Impressum'],
        ['/dankedankedanke.html', 'Danke'],
        ['/rss.html', 'RSS'],
        ['/status.html', 'Status'],
        ['/ascii/', 'ASCII playground'],
        ['/chat/', 'Signal'],
        ['/lite/', 'Lite'],
        ['/kiosk/', 'Kiosk'],
        ['/404.html', '404'],
    ];

    // The sweep's own blind spots, each built as the case that trips it: no
    // real page has them today, which is exactly why they need a fixture.
    test('the focus sweep reads the unfocused baseline and refuses a ring over an image', async ({ page }) => {
        const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==';
        await page.setContent(`<style>
            body { margin: 0; background: #fff; }
            :focus-visible { outline: 2px solid #000; outline-offset: 2px; }
            .rv:focus-visible { outline: none; background: #000; color: #fff; }
            .photo { background: url(${pixel}) center / cover; padding: 20px; }
            .veil { background: rgba(0, 0, 0, 0.05); padding: 20px; }
            .pinch { display: flex; margin: 20px; }
            .pinch i { width: 20px; background: #000; }
            </style>
            <button class="rv">first</button>
            <div class="photo"><button>over a photo</button></div>
            <div class="veil"><button>over a 5% veil</button></div>
            <div class="pinch"><i></i><button>between two black blocks</button><i></i></div>`);
        // One failed side is tolerated (a neighbour's marker), two are not:
        // the button pinched between black blocks loses left and right.
        // A 5% black veil on white is near-white: a black ring holds there,
        // and only reads as failing if the veil's alpha is ignored.
        // The real Tab leaves the focus on the first stop — the reverse-video
        // one, whose only mark is the change a focused baseline cannot see.
        await page.keyboard.press('Tab');
        const sweep = await page.evaluate(FOCUS_SWEEP);
        expect(sweep.stops).toBe(4);
        expect(sweep.bad).toEqual([
            'button: ring drawn over an image (div.photo)',
            'button: ring 1.00:1 against its background',
        ]);
    });

    for (const [url, name] of pages) {
        test(`${name} page has no JS errors and every tab stop shows its focus`, async ({ page }) => {
            // Fixture data: the deploy gate runs this suite against the
            // live feed, and the sweep's verdict must not hinge on which
            // events happen to be on the calendar that day.
            await useEventsFixture(page);
            const errors = [];
            page.on('pageerror', (err) => errors.push(err.message));
            // The footer percent is stamped into the HTML at build time; a
            // funding.json request from any page means main.js grew the fetch
            // back (it ran on all seven layout pages before).
            const fundingRequests = [];
            page.on('request', (req) => {
                if (/\/funding\.json(\?|$)/.test(req.url())) fundingRequests.push(req.url());
            });
            await page.goto(url);
            await page.waitForLoadState('networkidle');
            expect(errors).toEqual([]);
            expect(fundingRequests, 'no page fetches funding.json').toEqual([]);

            // Same page, same load: every tab stop is visible and marked (see
            // FOCUS_SWEEP). One real Tab first — it sets keyboard modality, and
            // where a skip link exists it has to be the first thing Tab reaches.
            await page.keyboard.press('Tab');
            if (await page.locator('.skip-link').count()) {
                expect(await page.evaluate(() => document.activeElement?.className ?? ''),
                    `${name}: the first Tab does not land on the skip link`).toContain('skip-link');
            }
            await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });
            const sweep = await page.evaluate(FOCUS_SWEEP);
            expect(sweep.stops, `${name}: no focusable element reached`).toBeGreaterThan(0);
            expect(sweep.bad, `${name}: tab stops without a visible focus`).toEqual([]);
            // The w/a/s/d mode recolours the ring (main.js SpatialNav): every
            // stop has to stay marked under it too. From the same place as the
            // first sweep — that one ended at the page bottom, where the
            // scroll-top button has faded in.
            await page.evaluate(() => scrollTo(0, 0));
            await expect(page.locator('.scroll-top.visible')).toHaveCount(0);
            await page.evaluate(() => { document.documentElement.dataset.spatnav = ''; });
            const nerd = await page.evaluate(FOCUS_SWEEP);
            expect(nerd.bad, `${name}: tab stops without a visible focus in w/a/s/d mode`).toEqual([]);
            // The scroll-top button only shows once scrolled (rAF), so the
            // sweeps above never reach it. At the page end it sits on the
            // footer bar — on a phone without the lift, where an ink ring
            // fails 3:1. The sweep is synchronous: no rAF hides it mid-sweep.
            await page.evaluate(() => { delete document.documentElement.dataset.spatnav; scrollTo(0, document.documentElement.scrollHeight); });
            if (await page.evaluate(() => !!document.querySelector('.scroll-top') && scrollY > 400)) {
                await expect(page.locator('.scroll-top.visible')).toHaveCount(1);
                const end = await page.evaluate(FOCUS_SWEEP);
                expect(end.bad.filter((b) => b.includes('scroll-top')), `${name}: the scroll-top button shows no focus at the page end`).toEqual([]);
            }
        });
    }
});

// ─── Signal Redirect Stubs ───────────────────────────────────────────────────

test.describe('Signal redirect stubs', () => {
    // invite-*/join-* are 0-second redirects to Signal: reachable but noindex and out
    // of the sitemap. They redirect off-site to signal.group, so we fetch the static
    // HTML directly instead of adding them to the no-JS-errors page list (a browser
    // goto would follow the redirect off-site and hang on networkidle).
    const stubs = ['/join-info/', '/join-talk/', '/invite-info/', '/invite-talk/'];

    for (const url of stubs) {
        test(`${url} is noindex and redirects to Signal`, async ({ request }) => {
            const res = await request.get(url);
            expect(res.status()).toBe(200);
            const html = await res.text();
            expect(html).toMatch(/name=["']robots["'][^>]*noindex/i);
            expect(html).toMatch(/http-equiv=["']refresh["'][^>]*signal\.group/i);
            expect(html).toMatch(/window\.location\.replace\(['"]https:\/\/signal\.group\//);
        });
    }
});

// ─── Kiosk view ──────────────────────────────────────────────────────────────

test.describe('Kiosk view', () => {
    // The wall clock is pinned so the timing cases below are assertable at all.
    // Every event is dated against this instant, not against "now", so the test
    // means the same thing at 03:00 in CI as it does at noon locally.
    const NOW = new Date('2026-09-01T19:30:00');
    const DAY = '2026-09-01';
    const NEXT = '2026-09-02';

    /**
     * Four timing cases the old renderer got wrong or could not show at all.
     * The marker used to gate on "started less than 3 h ago" and ignore
     * endTime, so it dropped a long-running event and clung to a finished one.
     */
    function kioskData() {
        const ev = (o) => ({
            subtitle: '', description: '', location: '', endDate: o.date,
            tags: [], type: '', source: 'bitcircus101', uid: o.title, ...o,
        });
        return {
            lastSync: NOW.toISOString(),
            // who is a friend comes from here (events-core relationMap), not
            // from the source name — without it the wall would show everything
            sources: [
                { id: 'bitcircus', name: 'bitcircus101', relation: 'own' },
                { id: 'datenburg', name: 'Datenburg e.V.', relation: 'friend' },
            ],
            events: [
                // runs 15:00–22:00 → started 4.5 h ago, still running.
                // The 3 h heuristic called this over.
                ev({
                    title: 'Läuft seit langem', date: DAY, time: '15:00', endTime: '22:00',
                    description: 'Kommt vorbei: https://matrix.to/#/!abc?via=x — wir haben Mate.',
                    location: 'Dorotheenstraße 101, Bonn',
                    tags: ['#offener-abend'],
                }),
                // ran 18:00–19:00 → over half an hour ago: off the wall
                // (events-core isOver). The 3 h heuristic called it running.
                ev({ title: 'Schon vorbei', date: DAY, time: '18:00', endTime: '19:00' }),
                // 19:00–19:45 → short, still running inside the long one
                ev({ title: 'Gleich vorbei', date: DAY, time: '19:00', endTime: '19:45' }),
                // 19:00–22:00 → running, and overlapping BOTH of the above
                ev({
                    title: 'Parallel dazu', date: DAY, time: '19:00', endTime: '22:00',
                    description: 'https://example.org/nur-ein-link',
                    source: 'Datenburg e.V.',
                }),
                // 23:00 → after the whole bundle, so its own group
                ev({ title: 'Später allein', date: DAY, time: '23:00', endTime: '23:30' }),
                ev({ title: 'Morgen früh', date: NEXT, time: '10:00', endTime: '12:00' }),
            ],
        };
    }

    test('shows the events with their info texts, marks what runs and what is parallel', async ({ page }) => {
        await page.clock.install({ time: NOW });
        await useEventsFixture(page, kioskData());
        // rows=8 keeps everything on one page — paging has its own test below
        await page.goto('/kiosk/?rows=8');

        // Unlisted wall display: noindex, and none of the site chrome
        const robots = await page.locator('meta[name="robots"]').getAttribute('content');
        expect(robots).toContain('noindex');
        expect(await page.locator('nav, .footer__grid').count()).toBe(0);
        await expect(page.locator('#kiosk-clock')).toHaveText(/^19:30/);

        await expect(page.locator('.kiosk-ev')).toHaveCount(5);

        // The info text is the point of the view: it renders, and the raw URL
        // inside it does not — nobody reads a matrix.to link off a wall.
        const desc = page.locator('.kiosk-ev').filter({ hasText: 'Läuft seit langem' })
            .locator('.kiosk-ev__desc');
        await expect(desc).toHaveText('Kommt vorbei — wir haben Mate.');
        await expect(page.locator('.kiosk-ev__loc').first()).toContainText('Dorotheenstraße 101');

        // A description that is nothing BUT a link leaves no empty paragraph
        await expect(
            page.locator('.kiosk-ev').filter({ hasText: 'Parallel dazu' }).locator('.kiosk-ev__desc')
        ).toHaveCount(0);

        // Nothing anywhere on the wall renders a raw URL
        expect(await page.locator('.kiosk__list').innerText()).not.toMatch(/https?:\/\//);

        // "läuft" gates on the real end: the 4.5 h-old event still runs, and
        // the one that ended half an hour ago is not on the wall at all.
        await expect(page.locator('.kiosk-ev--now .kiosk-ev__title'))
            .toHaveText(['Läuft seit langem', 'Gleich vorbei', 'Parallel dazu']);
        await expect(page.locator('.kiosk-ev').filter({ hasText: 'Schon vorbei' })).toHaveCount(0);

        // Parallel events are bracketed as such — all three overlap the long
        // one, the short one included.
        await expect(page.locator('.kiosk-par')).toHaveCount(1);
        await expect(page.locator('.kiosk-par .kiosk-ev')).toHaveCount(3);
        await expect(page.locator('.kiosk-par__label')).toHaveCount(2);
        // "Später allein" starts after the bundle ends → not bracketed
        await expect(page.locator('.kiosk-par').filter({ hasText: 'Später allein' })).toHaveCount(0);

        // Days are labelled, today reverse-video via its own badge
        await expect(page.locator('.kiosk-day__label')).toHaveText(['HEUTE', 'MORGEN']);
        await expect(page.locator('.kiosk-day--today')).toHaveCount(1);

        await expect(page.locator('#kiosk-status')).toHaveText(/stand:.*quelle:/);
    });

    test('pages through the events without splitting a parallel bundle', async ({ page }) => {
        await page.clock.install({ time: NOW });
        await useEventsFixture(page, kioskData());
        // 3 fits the parallel bundle exactly; the bundle must never be cut.
        // pinnwand=off: this counts event pages only (the pinnwand has its own test)
        await page.goto('/kiosk/?rows=3&pinnwand=off');

        await expect(page.locator('#kiosk-status')).toContainText('seite 1/2');
        await expect(page.locator('.kiosk-par .kiosk-ev')).toHaveCount(3);
        await expect(page.locator('.kiosk-ev')).toHaveCount(3);

        await page.clock.runFor(21_000);
        await expect(page.locator('#kiosk-status')).toContainText('seite 2/2');
        await expect(page.locator('.kiosk-ev__title').first()).toHaveText('Später allein');
    });

    test('rotates through every page with a page count that holds still', async ({ page }) => {
        // The pages are deliberately UNEVEN in height: short entries first,
        // long descriptions after. Measuring the fit against whichever page
        // happens to be up recomputes the page count on every flip, which
        // resets the index and strands the wall — and it only shows up when
        // pages differ in height, so an even fixture would pass either way.
        await page.clock.install({ time: NOW });
        const long = 'Ein absichtlich langer Infotext, der über mehrere Zeilen läuft und damit '
            + 'so viel Platz frisst wie die echten Beschreibungen aus dem Kalender, die bei '
            + 'zweihundert Zeichen gekappt werden.';
        await useEventsFixture(page, {
            lastSync: NOW.toISOString(),
            sources: [],
            events: Array.from({ length: 8 }, (_, i) => ({
                title: `Termin ${i + 1}`,
                subtitle: '',
                description: i < 4 ? '' : long,
                location: '',
                date: `2026-09-${String(10 + i).padStart(2, '0')}`,
                time: '19:00',
                endDate: `2026-09-${String(10 + i).padStart(2, '0')}`,
                endTime: '22:00',
                tags: [], type: '', source: 'bitcircus101', uid: `mixed-${i}`,
            })),
        });
        await page.setViewportSize({ width: 1000, height: 520 });
        // pinnwand=off: jobs.json lands on its own schedule and would add a
        // page mid-count — this test is about the event pages holding still
        await page.goto('/kiosk/?rows=4&pinnwand=off');

        const readPage = async () => {
            const m = /seite (\d+)\/(\d+)/.exec(await page.locator('#kiosk-status').innerText());
            expect(m, 'status line must report a page').not.toBeNull();
            return [Number(m[1]), Number(m[2])];
        };

        const [, total] = await readPage();
        expect(total).toBeGreaterThan(1);

        const seen = [];
        const shown = [];
        for (let i = 0; i < total; i++) {
            const [current, reported] = await readPage();
            // the count must not move under the rotation
            expect(reported).toBe(total);
            seen.push(current);
            shown.push(...await page.locator('.kiosk-ev__title').allInnerTexts());
            await page.clock.runFor(21_000);
        }
        // every page came up exactly once, in order, and it wrapped back to 1
        expect(seen).toEqual(Array.from({ length: total }, (_, i) => i + 1));
        expect((await readPage())[0]).toBe(1);

        // and one full rotation shows every event exactly once — a page break
        // must not drop an event or repeat it
        expect(shown).toEqual(Array.from({ length: 8 }, (_, i) => `Termin ${i + 1}`));
    });

    test('never pushes the status bar off a small screen, however long the texts', async ({ page }) => {
        // The status bar is the wall's honesty channel — "⚠ daten alt",
        // "⚠ offline seit N min". A long list must page, not shove it past the
        // bottom edge, so the renderer measures the fit instead of trusting a
        // hard-coded row count.
        await page.clock.install({ time: NOW });
        const many = {
            lastSync: NOW.toISOString(),
            sources: [],
            events: Array.from({ length: 12 }, (_, i) => ({
                title: `Termin ${i + 1}`,
                subtitle: '',
                description: 'Ein absichtlich langer Infotext, der über mehrere Zeilen läuft und '
                    + 'damit genau so viel Platz frisst wie die echten Beschreibungen aus dem '
                    + 'Kalender, die bei 200 Zeichen gekappt werden.',
                location: 'Dorotheenstraße 101, Bonn',
                date: `2026-09-${String(10 + i).padStart(2, '0')}`,
                time: '19:00',
                endDate: `2026-09-${String(10 + i).padStart(2, '0')}`,
                endTime: '22:00',
                tags: [], type: '', source: 'bitcircus101', uid: `many-${i}`,
            })),
        };
        await useEventsFixture(page, many);
        await page.setViewportSize({ width: 1000, height: 500 });
        // rows=12 asks for everything at once — the fit must overrule it
        await page.goto('/kiosk/?rows=12');

        await expect(page.locator('#kiosk-status')).toContainText('seite 1/');
        // toBeInViewport, not toBeVisible: an element pushed below the fold is
        // still "visible" to Playwright.
        await expect(page.locator('#kiosk-status')).toBeInViewport();
        await expect(page.locator('.kiosk-ev').first()).toBeInViewport();

        const overflow = await page.locator('.kiosk__list')
            .evaluate((el) => el.scrollHeight - el.clientHeight);
        expect(overflow).toBeLessThanOrEqual(0);
        // and it really did drop events rather than squeeze them
        expect(await page.locator('.kiosk-ev').count()).toBeLessThan(12);
    });

    // ── settings: URL, panel, and the two staying in step ────────────────────

    test('a URL pins every setting, and the panel reflects what is on screen', async ({ page }) => {
        // The URL is how a wall gets pinned — hand a screen this link and it
        // must come up that way whatever anyone clicked on it before.
        await page.clock.install({ time: NOW });
        const data = kioskData();
        // a home calendar's event: at bitcircus101, so the narrow view keeps it
        data.sources.push({ id: 'toys', name: 'Look at my toys!', relation: 'home' });
        data.events.push({
            title: 'Bei uns zu Gast', date: NEXT, time: '18:00', endDate: NEXT, endTime: '20:00',
            subtitle: '', description: '', location: '', tags: [], type: '', source: 'Look at my toys!', uid: 'guest',
        });
        await useEventsFixture(page, data);
        await page.goto('/kiosk/?palette=amber&theme=light&info=off&source=bitcircus101&dwell=45&rows=6');

        const root = page.locator('html');
        await expect(root).toHaveAttribute('data-palette', 'amber');
        await expect(root).toHaveAttribute('data-theme', 'light');
        // info=off drops the paragraph from the DOM, it does not merely hide it:
        // the page fit is measured, so a hidden one would still cost a break
        await expect(page.locator('.kiosk-ev__desc')).toHaveCount(0);
        // source=bitcircus101 hides the friendly spaces. Asserted on the event,
        // not on the source label: narrow screens drop the side column by
        // design, so a label check would pass for the wrong reason there.
        await expect(page.locator('.kiosk-ev').filter({ hasText: 'Parallel dazu' })).toHaveCount(0);
        await expect(page.locator('.kiosk-ev').filter({ hasText: 'Bei uns zu Gast' })).toHaveCount(1);

        // the panel opens from the ⚙ and shows the live values, not defaults
        await page.locator('#kiosk-settings-open').click();
        await expect(page.locator('#kiosk-settings')).toBeVisible();
        await expect(page.locator('#kiosk-set-palette .kiosk-set__opt--on')).toHaveText('bernstein');
        await expect(page.locator('#kiosk-set-info .kiosk-set__opt--on')).toHaveText('aus');
        await expect(page.locator('#kiosk-set-source .kiosk-set__opt--on')).toHaveText('nur im bitcircus101');
        await expect(page.locator('#kiosk-set-dwell')).toHaveValue('45');
        await expect(page.locator('#kiosk-set-rows')).toHaveValue('6');

        // Escape closes it — a wall must not sit on an open settings panel —
        // and hands the keyboard back to the ⚙ instead of dropping it on <body>
        await page.locator('#kiosk-set-dwell').focus();
        await page.keyboard.press('Escape');
        await expect(page.locator('#kiosk-settings')).toBeHidden();
        await expect(page.locator('#kiosk-settings-open')).toBeFocused();

        // The promise only means something on a screen someone already fiddled
        // with — with an empty store, URL-first and storage-first look
        // identical. So put something in the store by hand (a URL alone does
        // NOT persist: a pinned link must not silently overwrite the local
        // choice) and only then check that a URL still overrules it.
        await page.locator('#kiosk-settings-open').click();
        await page.locator('#kiosk-set-palette .kiosk-set__opt', { hasText: 'weiß' }).click();
        // A pick by keyboard keeps the keyboard: the panel repaints on every
        // pick, and a rebuilt button is a button the focus has fallen off.
        const kurz = page.locator('#kiosk-set-info .kiosk-set__opt', { hasText: 'kurz' });
        await kurz.focus();
        await page.keyboard.press('Enter');
        await expect(kurz).toHaveAttribute('aria-pressed', 'true');
        await expect(kurz).toBeFocused();
        expect(await page.evaluate(() => localStorage.getItem('bc.kiosk.palette'))).toBe('mono');

        await page.goto('/kiosk/?palette=green&theme=dark&info=full&source=all');
        await expect(root).toHaveAttribute('data-palette', 'green');
        await expect(root).not.toHaveAttribute('data-theme', 'light');
        await expect(page.locator('.kiosk-ev__desc').first()).toBeVisible();
        await expect(page.locator('.kiosk-ev').filter({ hasText: 'Parallel dazu' })).toHaveCount(1);
    });

    test('the panel writes back to the URL, so the screen stays copyable', async ({ page }) => {
        await page.clock.install({ time: NOW });
        await useEventsFixture(page, kioskData());
        await page.goto('/kiosk/');

        // a default URL stays clean — no parameters for values nobody changed
        expect(new URL(page.url()).search).toBe('');

        await page.locator('#kiosk-settings-open').click();
        await page.locator('#kiosk-set-info .kiosk-set__opt', { hasText: 'kurz' }).click();
        await page.locator('#kiosk-set-palette .kiosk-set__opt', { hasText: 'rainbow' }).click();

        const q = new URL(page.url()).searchParams;
        expect(q.get('info')).toBe('short');
        expect(q.get('palette')).toBe('pride');
        // only the changed ones — theme was never touched
        expect(q.get('theme')).toBeNull();

        await expect(page.locator('html')).toHaveAttribute('data-palette', 'pride');
        await expect(page.locator('.kiosk__list')).toHaveClass(/kiosk__list--info-short/);

        // The idle timeout closes the panel under the keyboard — the focus
        // goes to the ⚙, not to <body>
        await page.locator('#kiosk-set-palette .kiosk-set__opt', { hasText: 'rainbow' }).focus();
        await page.clock.fastForward(91_000);
        await expect(page.locator('#kiosk-settings')).toBeHidden();
        await expect(page.locator('#kiosk-settings-open')).toBeFocused();

        // and it survives a reload without the URL, through storage
        await page.goto('/kiosk/');
        await expect(page.locator('html')).toHaveAttribute('data-palette', 'pride');

        // reset puts everything back and empties the URL again
        await page.locator('#kiosk-settings-open').click();
        await page.locator('#kiosk-set-reset').click();
        await expect(page.locator('html')).toHaveAttribute('data-palette', 'standard');
        expect(new URL(page.url()).search).toBe('');
    });

    test('the footer icons cycle colour and invert, and dwell really re-times the flip', async ({ page }) => {
        await page.clock.install({ time: NOW });
        await useEventsFixture(page, kioskData());
        await page.goto('/kiosk/?rows=3');

        // ◉ steps through the palettes and wraps
        const order = ['green', 'amber', 'mono', 'pride', 'standard'];
        for (const want of order) {
            await page.locator('#kiosk-palette').click();
            await expect(page.locator('html')).toHaveAttribute('data-palette', want);
        }

        // ◐ inverts and says so to assistive tech
        await page.locator('#kiosk-theme').click();
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
        await expect(page.locator('#kiosk-theme')).toHaveAttribute('aria-pressed', 'true');
        await page.locator('#kiosk-theme').click();
        await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'light');

        // dwell must re-arm the running interval, not just be stored: at 60 s
        // the page must NOT have flipped after the old 20 s.
        await page.locator('#kiosk-settings-open').click();
        await page.locator('#kiosk-set-dwell').fill('60');
        await page.locator('#kiosk-set-dwell').blur();
        await page.keyboard.press('Escape');
        await expect(page.locator('#kiosk-status')).toContainText('seite 1/');

        await page.clock.runFor(25_000);
        await expect(page.locator('#kiosk-status')).toContainText('seite 1/');
        await page.clock.runFor(40_000);
        await expect(page.locator('#kiosk-status')).toContainText('seite 2/');
    });

    test('auto mode steps the colour and inverts once per full trip', async ({ page }) => {
        // Burn-in protection: a wall shows near-static text for weeks. Rotating
        // the hue alone leaves the same pixels lit, so a full trip through the
        // palettes must also flip light/dark — that is the part that helps.
        await page.clock.install({ time: NOW });
        await useEventsFixture(page, kioskData());
        await page.goto('/kiosk/?cycle=on&palette=standard&theme=dark');

        const root = page.locator('html');
        const STEP = 20 * 60_000; // CYCLE_MS
        // fastForward, not runFor: runFor replays every intermediate tick, and
        // the 1 s clock alone is 8000+ round trips across this much simulated
        // time. Here only the 20 min step matters.
        const step = () => page.clock.fastForward(STEP);

        for (const want of ['green', 'amber', 'mono', 'pride']) {
            await step();
            await expect(root).toHaveAttribute('data-palette', want);
            // no inversion mid-trip
            await expect(root).not.toHaveAttribute('data-theme', 'light');
        }

        // the step that wraps back to the first palette also inverts
        await step();
        await expect(root).toHaveAttribute('data-palette', 'standard');
        await expect(root).toHaveAttribute('data-theme', 'light');

        // and it is genuinely opt-in: off means nothing moves
        await page.goto('/kiosk/?cycle=off&palette=standard&theme=dark');
        await step();
        await step();
        await expect(root).toHaveAttribute('data-palette', 'standard');
        await expect(root).not.toHaveAttribute('data-theme', 'light');
    });

    test('rainbow mode colours the structure but leaves the text readable', async ({ page }) => {
        // Six-colour body text is a flag, not a timetable. The day labels and
        // rules take the stripes; the entries keep the normal ink.
        await page.clock.install({ time: NOW });
        await useEventsFixture(page, kioskData());
        await page.goto('/kiosk/?palette=pride&rows=12');

        const dayColors = await page.locator('.kiosk-day__label')
            .evaluateAll((els) => els.map((el) => getComputedStyle(el).color));
        expect(dayColors.length).toBeGreaterThan(1);
        // consecutive days differ — that is the whole point of the mode
        expect(new Set(dayColors).size).toBe(dayColors.length);

        // the event text does NOT take a stripe
        const titleColors = await page.locator('.kiosk-ev__title')
            .evaluateAll((els) => els.map((el) => getComputedStyle(el).color));
        expect(new Set(titleColors).size).toBe(1);
        expect(dayColors).not.toContain(titleColors[0]);
    });

    // ── pinnwand page ────────────────────────────────────────────────────────

    const pin = (page) => page.locator('.kiosk-pin');
    const readPage = async (page) => {
        const m = /seite (\d+)\/(\d+)/.exec(await page.locator('#kiosk-status').innerText());
        return m ? [Number(m[1]), Number(m[2])] : [1, 1];
    };
    // Flip until the pinnwand is up; how many event pages come first depends
    // on the viewport, so the walk is bounded, not counted.
    const flipToPinnwand = async (page, dwellMs = 5_000, max = 12) => {
        for (let i = 0; i < max && !(await pin(page).count()); i++) await page.clock.runFor(dwellMs);
        await expect(pin(page)).toHaveCount(1);
    };
    /**
     * What a QR actually encodes, without a decoder (CI's Linux Chromium has no
     * BarcodeDetector): build the matrix for `text` with the same library and
     * compare it module by module with the drawn path, quiet zone included.
     */
    const qrEncodes = (svg, text) => svg.evaluate((el, t) => {
        const qr = window.qrcode(0, 'M');
        qr.addData(t);
        qr.make();
        const n = qr.getModuleCount();
        const want = [];
        for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) want.push(`${c + 4},${r + 4}`);
        const got = [...el.querySelector('.kiosk-qr__fg').getAttribute('d').matchAll(/M(\d+) (\d+)/g)]
            .map((m) => `${m[1]},${m[2]}`);
        return {
            quietZone: el.getAttribute('viewBox') === `0 0 ${n + 8} ${n + 8}`,
            modules: got.length > 200 && JSON.stringify(got.sort()) === JSON.stringify(want.sort()),
        };
    }, text);

    test('the pinnwand joins the rotation with a scannable QR per note, and can be switched off', async ({ page }) => {
        // The wall and the web board meet here: after the event pages comes a
        // page of job-board notes, each with a QR code a phone can scan. The
        // wall is the target, so this runs at wall size on both projects.
        await page.setViewportSize({ width: 1920, height: 1080 });
        await page.clock.install({ time: NOW });
        await useEventsFixture(page, kioskData());
        // One posting and one Chiffre up on DAY. Must NOT show: an expired
        // posting (expiry is JobsCore's call, not the kiosk's), an active one
        // with a non-https url (the same second lock as jobs.js), an expired
        // Chiffre and an active one whose id breaks the 0x… rule.
        const job = { company: 'ACME GmbH', location: 'Bonn', employment: ['full-time', 'part-time'] };
        const chi = { level: 'experienced', location: 'Bonn/Köln oder remote', employment: ['part-time'],
            skills: ['rust'], about: 'Baut gern Dinge, die blinken.' };
        await useJobsFixture(page, {
            postings: [
                { ...job, id: 'acme', title: 'Embedded-Entwickler:in (m/w/d)',
                  url: 'https://acme.example/jobs/embedded', from: DAY, months: 1 },
                { ...job, id: 'old', title: 'Längst vorbei',
                  url: 'https://old.example/job', from: '2026-07-01', months: 1 },
                { ...job, id: 'evil', title: 'javascript: URL',
                  url: 'javascript:window.__pwned = 1', from: DAY, months: 1 },
            ],
            chiffre: [
                { ...chi, id: '0x2a', headline: 'Embedded / Rust <sucht> Teilzeit', from: DAY, months: 1 },
                { ...chi, id: '0x07', headline: 'Schon abgenommen', from: '2026-07-01', months: 1 },
                { ...chi, id: '"><img src=x onerror="window.__pwned = 1">', headline: 'Böse Chiffre',
                  from: DAY, months: 1 },
            ],
            // Dauerplatz: two pass; a plain-http url and a blank name do not
            karussell: [
                { name: 'Leihbar <e.V.>', url: 'https://leihbar.example' },
                { name: 'Kult 41', url: 'https://kult41.example' },
                { name: 'Unsicher', url: 'http://plain.example' },
                { name: '   ', url: 'https://blank.example' },
            ],
        });

        // green palette: the QR must NOT take the phosphor colours
        await page.goto('/kiosk/?rows=8&dwell=5&palette=green');
        await expect(page.locator('.kiosk-ev').first()).toBeVisible();
        await expect(pin(page)).toHaveCount(0);           // the events come first
        await expect(page.locator('#kiosk-status')).toContainText(/seite 1\/\d.*quelle: bitcircus101\.de\/termine/);
        await expect(page.locator('.kiosk__path')).toHaveText('/termine');
        await flipToPinnwand(page);
        // it is the LAST page of the rotation, and the status line and header name its source
        const [at, of] = await readPage(page);
        expect(at).toBe(of);
        await expect(page.locator('#kiosk-status')).toContainText('quelle: bitcircus101.de/pinnwand');
        await expect(page.locator('.kiosk__path')).toHaveText('/pinnwand');

        await expect(page.locator('.kiosk-note')).toHaveCount(3);
        const slotsNote = page.locator('.kiosk-note--slots');
        await expect(slotsNote.locator('.kiosk-note__title')).toHaveText('dauerplatz im karussell');
        await expect(slotsNote.locator('.kiosk-note__sub')).toHaveText('Leihbar <e.V.> · Kult 41');
        await expect(slotsNote.locator('svg')).toHaveCount(0);
        const jobNote = page.locator('.kiosk-note--job');
        await expect(jobNote.locator('.kiosk-note__title')).toHaveText('Embedded-Entwickler:in (m/w/d)');
        await expect(jobNote.locator('.kiosk-note__sub')).toHaveText('ACME GmbH · Bonn');
        await expect(jobNote.locator('.kiosk-note__facts')).toHaveText('Vollzeit · Teilzeit');
        await expect(jobNote.locator('.kiosk-note__url')).toHaveText('acme.example');
        const qr = jobNote.locator('svg.kiosk-qr');
        await expect(qr).toHaveAttribute('role', 'img');
        await expect(qr).toHaveAttribute('aria-label', /Embedded-Entwickler:in.*ACME GmbH.*acme\.example/);
        expect(await qrEncodes(qr, 'https://acme.example/jobs/embedded')).toEqual({ quietZone: true, modules: true });

        // The Chiffre note: text escaped, QR onto its card on the web board
        const chiNote = page.locator('.kiosk-note--chiffre');
        await expect(chiNote).toHaveCount(1);
        await expect(chiNote.locator('.kiosk-note__title')).toHaveText('Embedded / Rust <sucht> Teilzeit');
        await expect(chiNote.locator('.kiosk-note__sub')).toHaveText('Erfahren · Bonn/Köln oder remote');
        await expect(chiNote.locator('.kiosk-note__facts')).toHaveText('zuschrift unter chiffre 0x2a');
        await expect(chiNote.locator('svg.kiosk-qr')).toHaveAttribute('aria-label', /Chiffre 0x2a/);
        expect(await qrEncodes(chiNote.locator('svg.kiosk-qr'), 'https://bitcircus101.de/pinnwand#chiffre-0x2a'))
            .toEqual({ quietZone: true, modules: true });

        // dark on light whatever the palette, and big enough to scan off a wall
        const look = await qr.evaluate((svg) => ({
            bg: getComputedStyle(svg.querySelector('.kiosk-qr__bg')).fill,
            fg: getComputedStyle(svg.querySelector('.kiosk-qr__fg')).fill,
            share: svg.getBoundingClientRect().height / window.innerHeight,
        }));
        expect(look.bg).toBe('rgb(255, 255, 255)');
        expect(look.fg).toBe('rgb(0, 0, 0)');
        expect(look.share).toBeGreaterThanOrEqual(0.22);
        await expect(page.locator('.kiosk-pin__more')).toHaveText('alle zettel: bitcircus101.de/pinnwand');
        expect(await page.evaluate(() => window.__pwned)).toBeUndefined();

        // The panel switch drops the page on the spot and pins it in the URL
        await page.locator('#kiosk-settings-open').click();
        await page.locator('#kiosk-set-pinnwand').uncheck();
        await expect(pin(page)).toHaveCount(0);
        expect(new URL(page.url()).searchParams.get('pinnwand')).toBe('off');
        // ...and the header finds its way back to the events
        await expect(page.locator('.kiosk__path')).toHaveText('/termine');
        await page.keyboard.press('Escape');

        // Nothing up → one invite note pointing at the board itself
        await useJobsFixture(page, { postings: [], chiffre: [], karussell: [] });
        await page.goto('/kiosk/?rows=8&dwell=5&pinnwand=on');
        await flipToPinnwand(page);
        await expect(page.locator('.kiosk-note')).toHaveCount(1);
        const invite = page.locator('.kiosk-note--invite');
        await expect(invite.locator('.kiosk-note__title')).toHaveText('frei für euren zettel :)');
        await expect(invite.locator('svg.kiosk-qr')).toHaveAttribute('aria-label', /bitcircus101\.de\/pinnwand/);
        expect(await qrEncodes(invite.locator('svg.kiosk-qr'), 'https://bitcircus101.de/pinnwand'))
            .toEqual({ quietZone: true, modules: true });
        await expect(page.locator('.kiosk-pin__more')).toHaveCount(0);

        // Nothing posted but Dauerplatz names (the live state): the invite keeps
        // its lone-note size, the Dauerplatz note sits below it, both on screen
        await useJobsFixture(page, { postings: [], chiffre: [],
            karussell: [{ name: 'Leihbar', url: 'https://leihbar.example' }] });
        for (const size of [{ width: 1920, height: 1080 }, { width: 1080, height: 1920 }]) {
            await page.setViewportSize(size);
            await page.goto('/kiosk/?rows=8&dwell=5&pinnwand=on');
            await flipToPinnwand(page);
            await expect(page.locator('.kiosk-note')).toHaveCount(2);
            const qrShare = await invite.locator('svg.kiosk-qr')
                .evaluate((svg) => svg.getBoundingClientRect().height / window.innerHeight);
            expect(qrShare).toBeCloseTo(0.5, 2);
            await expect(page.locator('.kiosk-note--slots .kiosk-note__sub')).toHaveText('Leihbar');
            await expect(page.locator('.kiosk-note--slots')).toBeInViewport({ ratio: 1 });
        }
        await page.setViewportSize({ width: 1920, height: 1080 });

        // An IDN host reads in Unicode on the note; the code still carries ASCII
        await useJobsFixture(page, {
            postings: [{ ...job, id: 'idn', title: 'Werkstatt München',
                url: 'https://www.münchen.example/job', from: DAY, months: 1 }],
            chiffre: [], karussell: [],
        });
        await page.goto('/kiosk/?rows=8&dwell=5&pinnwand=on');
        await flipToPinnwand(page);
        const idnNote = page.locator('.kiosk-note--job');
        await expect(idnNote.locator('.kiosk-note__url')).toHaveText('münchen.example');
        await expect(idnNote.locator('svg.kiosk-qr')).toHaveAttribute('aria-label', /\(münchen\.example\)$/);
        expect(await qrEncodes(idnNote.locator('svg.kiosk-qr'), 'https://www.xn--mnchen-3ya.example/job'))
            .toEqual({ quietZone: true, modules: true });

        // Switched off by URL: jobs.json is not even fetched, and a full
        // rotation passes without the page
        let jobsRequests = 0;
        page.on('request', (req) => { if (/\/jobs\.json/.test(req.url())) jobsRequests++; });
        await page.goto('/kiosk/?rows=8&dwell=5&pinnwand=off');
        await expect(page.locator('.kiosk-ev').first()).toBeVisible();
        const [, pages] = await readPage(page);
        for (let i = 0; i <= pages; i++) {
            await expect(pin(page)).toHaveCount(0);
            await page.clock.runFor(5_000);
        }
        expect(jobsRequests).toBe(0);
    });

    test('the pinnwand survives the refresh and every note fits the screen, landscape or portrait', async ({ page }) => {
        await page.clock.install({ time: NOW });
        // Eight single events on eight days: at rows=1 that is eight event
        // pages, so one trip takes 8 × 60 s — past the 5-min data refresh.
        // Resetting the rotation on refresh used to mean the pinnwand, the last
        // page, never came up at all.
        await useEventsFixture(page, {
            lastSync: NOW.toISOString(),
            sources: [],
            events: Array.from({ length: 8 }, (_, i) => ({
                title: `Termin ${i + 1}`, subtitle: '', description: '', location: '',
                date: `2026-09-${String(10 + i).padStart(2, '0')}`, time: '19:00',
                endDate: `2026-09-${String(10 + i).padStart(2, '0')}`, endTime: '22:00',
                tags: [], type: '', source: 'bitcircus101', uid: `pin-${i}`,
            })),
        });
        const titles = Array.from({ length: 6 }, (_, i) => `Stelle ${i + 1}: Entwickler:in für sehr lange Titel (m/w/d)`);
        await useJobsFixture(page, {
            postings: titles.map((title, i) => ({
                id: `p${i}`, title, company: `Firma ${i + 1} GmbH`, location: 'Bonn', employment: ['full-time'],
                // newest first on the wall — `from` descends with i
                url: `https://firma${i + 1}.example/jobs/${i}`, from: `2026-08-${String(30 - i).padStart(2, '0')}`, months: 1,
            })),
            chiffre: [],
            karussell: [],
        });

        await page.setViewportSize({ width: 1920, height: 1080 });
        await page.goto('/kiosk/?rows=1&dwell=60');
        await expect(page.locator('#kiosk-status')).toContainText('seite 1/');
        await flipToPinnwand(page, 60_000, 12);

        // Every note reachable, none clipped: walk the pinnwand pages on a
        // portrait wall and on a small landscape screen, collecting what shows
        // and checking that each page fits. A counted split (3 per page)
        // clipped the third note on both.
        for (const [width, height] of [[1080, 1920], [1000, 520]]) {
            await page.setViewportSize({ width, height });
            await page.goto('/kiosk/?rows=8&dwell=5');
            await flipToPinnwand(page);
            const seen = [];
            for (let i = 0; i < titles.length && (await pin(page).count()); i++) {
                const fit = await page.locator('.kiosk__list').evaluate((el) => {
                    const box = el.getBoundingClientRect();
                    return {
                        overflow: el.scrollHeight - el.clientHeight,
                        // the notes themselves, not just the scroll box: each one
                        // ends above the list's bottom edge
                        clipped: [...el.querySelectorAll('.kiosk-note')]
                            .filter((n) => n.getBoundingClientRect().bottom > box.bottom + 1).length,
                    };
                });
                expect(fit, `${width}x${height}`).toEqual({ overflow: 0, clipped: 0 });
                seen.push(...await page.locator('.kiosk-note__title').allInnerTexts());
                await page.clock.runFor(5_000);
            }
            expect(seen, `${width}x${height}: every note, once, in order`).toEqual(titles);
        }
    });

    test('every control is big enough to tap on a phone', async ({ page }) => {
        // The kiosk is a wall display, but it is reached from a phone to set it
        // up — and that is the only time anyone touches these at all. Measured
        // before this gate existed: the footer icons came out 23x23, under the
        // WCAG 2.5.8 floor, and the settings rows 27-29px.
        //
        // Unlike .nav__util and the carousel dots, these do NOT keep a small
        // visible box with a grown ::after zone: those have neighbours within a
        // finger's width, so a wider zone would eat the next control's taps.
        // Here there is room, so the visible box is the zone.
        await page.setViewportSize({ width: 393, height: 727 });
        await page.clock.install({ time: NOW });
        await useEventsFixture(page, kioskData());
        await page.goto('/kiosk/');

        await expectHitZones(page, [
            ['#kiosk-theme', 40, 40],
            ['#kiosk-palette', 40, 40],
            ['#kiosk-settings-open', 40, 40],
        ]);

        await page.locator('#kiosk-settings-open').click();
        await expect(page.locator('#kiosk-settings')).toBeVisible();

        // The panel used to be anchored to the viewport, which laid it over the
        // very buttons that open and close it. Stated as geometry rather than
        // as a tap zone on purpose: a zone measurement shrinks by however much
        // the overlap happens to be, so it reads as "a bit small" — a partly
        // buried close button is not a sizing problem, and a gate that phrases
        // it as one lets a small overlap through.
        const clash = await page.evaluate(() => {
            const p = document.querySelector('.kiosk-settings').getBoundingClientRect();
            return [...document.querySelectorAll('.kiosk__ctl')]
                .map((el) => ({ el, b: el.getBoundingClientRect() }))
                .filter(({ b }) => b.left < p.right && b.right > p.left &&
                                   b.top < p.bottom && b.bottom > p.top)
                .map(({ el }) => el.id);
        });
        expect(clash, 'the open panel covers the controls that operate it').toEqual([]);

        await expectHitZones(page, [
            ['#kiosk-theme', 40, 40],
            ['#kiosk-palette', 40, 40],
            ['#kiosk-settings-open', 40, 40],
        ]);

        // Controls INSIDE the panel are scrolled in first — it is a scroll
        // container on a phone, and probing something clipped at its edge
        // measures the scroll position, not the control.
        for (const sel of ['#kiosk-set-rows', '#kiosk-set-dwell',
                           '#kiosk-set-reset', '#kiosk-settings-close']) {
            await page.locator(sel).scrollIntoViewIfNeeded();
            await expectHitZones(page, [[sel, 40, 40]]);
        }

        // The 16px checkbox is NOT the target — the label wraps it, so a tap
        // anywhere on the row toggles it, the same reading the events toolbar
        // takes. Measuring the input would fail on a control that is perfectly
        // tappable, so the labels are what gets swept.
        await page.locator('.kiosk-set__check').first().scrollIntoViewIfNeeded();
        const rows = await hitBoxes(page, '.kiosk-set__check, .kiosk-set__field');
        expect(rows.length, 'no settings rows measured').toBeGreaterThan(3);
        expect(
            rows.filter((z) => z.w < 40 || z.h < 40).map((z) => `${z.w}x${z.h} "${z.text}"`),
            'settings rows under the tap floor',
        ).toEqual([]);

        // The option chips are swept rather than listed, so a new one inherits
        // the gate. Row by row, each scrolled in first: the panel is a scroll
        // container on a phone, and a chip clipped at its edge genuinely has
        // less to hit right then — measured 29px instead of 43 that way, which
        // says where the panel was scrolled, not how big the chip is. A finger
        // scrolls before it taps; so does this.
        let measured = 0;
        for (const row of ['#kiosk-set-palette', '#kiosk-set-info', '#kiosk-set-source']) {
            await page.locator(row).scrollIntoViewIfNeeded();
            const chips = await hitBoxes(page, `${row} .kiosk-set__opt`);
            expect(chips.length, `${row}: no chips measured`).toBeGreaterThan(1);
            measured += chips.length;
            expect(
                chips.filter((z) => z.w < 40 || z.h < 40).map((z) => `${z.w}x${z.h} "${z.text}"`),
                `${row}: chips under the tap floor`,
            ).toEqual([]);
        }
        expect(measured, 'the sweep would be vacuous').toBeGreaterThan(8);
    });

    test('a junk URL parameter falls back instead of breaking the wall', async ({ page }) => {
        await page.clock.install({ time: NOW });
        await useEventsFixture(page, kioskData());
        await page.goto('/kiosk/?palette=chartreuse&info=maybe&rows=999&dwell=-3');

        await expect(page.locator('html')).toHaveAttribute('data-palette', 'standard');
        await expect(page.locator('.kiosk-ev__desc').first()).toBeVisible();
        // numbers clamp to their range rather than being taken literally
        await page.locator('#kiosk-settings-open').click();
        await expect(page.locator('#kiosk-set-rows')).toHaveValue('12');
        await expect(page.locator('#kiosk-set-dwell')).toHaveValue('5');
    });
});

// ─── Lite version ────────────────────────────────────────────────────────────

test.describe('Lite version', () => {
    // /lite/ is the ultra-light, zero-JS text view of the homepage. The point is
    // that it stays minimal — so we pin the invariants, not the prose.
    //
    // The tracked page carries the no-data placeholder: its event list is
    // written on live only (scripts/build-lite-events.mjs, by the sync and the
    // deploy). A test that needs the list serves what the generator makes of
    // the events fixture — the real script, on a throwaway copy, so the
    // tracked file stays clean.
    const liteWith = (data) => {
        const dir = fs.mkdtempSync(join(os.tmpdir(), 'bc101-lite-'));
        try {
            const json = join(dir, 'events-data.json');
            const html = join(dir, 'index.html');
            fs.writeFileSync(json, JSON.stringify(data));
            fs.copyFileSync(join(__dirname, '..', 'lite', 'index.html'), html);
            execFileSync(process.execPath, [join(__dirname, '..', 'scripts', 'build-lite-events.mjs'), json, html], { stdio: 'pipe' });
            return fs.readFileSync(html, 'utf8');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    };
    const serveLite = (page, body) =>
        page.route('**/lite/', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body }));

    test('/lite/ is self-contained, script-free and noindex', async ({ request }) => {
        const res = await request.get('/lite/');
        expect(res.status()).toBe(200);
        const html = await res.text();
        // Alternate view of the homepage → kept out of the index
        expect(html).toMatch(/name=["']robots["'][^>]*noindex/i);
        // Minimal forever: no scripts, no external stylesheet (all CSS inline)
        expect(html).not.toMatch(/<script/i);
        expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet/i);
        // Offers the way back to the full site up top, not only in the footer
        // (it hid there, and nobody found it)
        const back = html.indexOf('href="../index.html"');
        expect(back, 'no link to the full site').toBeGreaterThan(-1);
        expect(back, 'the link to the full site comes only after the first section').toBeLessThan(html.indexOf('<h2'));
    });

    test('every link on /lite/ is big enough to tap', async ({ page }) => {
        // The page is nothing but links, and each one is a single line of a 27px
        // line box carrying only ~19px of ink. The CSS spends that reserved
        // slack on the tap zone, which is why this is a sweep and not a list:
        // any new link inherits the rule, and any edit that drops it fails here.
        // With the event list filled, as live serves it.
        await serveLite(page, liteWith(buildEventsData()));
        await page.goto('/lite/');
        await expect(page.locator('ul.termine > li').first()).toBeVisible();
        const zones = await hitBoxes(page, 'a[href]:not(footer a)');
        // A sweep that measured nothing would pass without testing anything.
        expect(zones.length, 'no links measured — the sweep would be vacuous').toBeGreaterThan(15);
        const small = zones.filter((z) => z.w < 24 || z.h < 24);
        expect(small.map((z) => `${z.w}x${z.h} "${z.text}"`), 'links under the 24px WCAG floor').toEqual([]);

        // The footer is the one place 24 is out of reach. Its two links sit 7px
        // apart inside a run of text — "(große Grafik, Karte, Live-Termine) · …
        // · …" — so 23px is the hard ceiling before their zones start stealing
        // from each other, and only a visibly roomier footer would buy the last
        // pixel. WCAG 2.5.8 exempts a target inside a sentence for exactly this
        // reason. They are still measured, at the height the CSS does reach, so
        // they cannot quietly collapse back to bare text either.
        // Not "both": at a desktop width the second one wraps across two lines,
        // which puts its centre in the gap between them — the probe's blind spot,
        // and a link that tall needs no help anyway.
        const foot = await hitBoxes(page, 'footer a[href]');
        expect(foot.length, 'no footer links measured').toBeGreaterThan(0);
        // 20, not 23: bare footer links measure 17px and the rule takes them to
        // 23-25 depending on the font's metrics (CI's monospace reads a pixel
        // narrower than a local one — that spread is what made the first version
        // of this gate fail on the machine rather than on the page). Anything
        // from 18 to 23 tells those two states apart; 20 sits in the middle, so
        // the gate neither trips on a font nor sleeps through the rule going away.
        expect(foot.filter((z) => z.w < 24 || z.h < 20).map((z) => `${z.w}x${z.h} "${z.text}"`),
            'footer links below what the line box allows').toEqual([]);
    });

    test('the event list shows a series once, a cancelled date struck through, and on a phone the date above the title', async ({ page, isMobile }) => {
        // Calendar math, not 24 h steps: Date.now() + n days crosses a DST
        // switch an hour off, and near midnight that is the wrong day.
        const plusDays = (iso, n) => {
            const [y, m, d] = iso.split('-').map(Number);
            return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
        };
        const data = buildEventsData();
        const first = data.events[0].date; // +2 days, the earliest card
        const weekly = (date, title) => ({
            title, subtitle: '', description: '', location: 'Dorotheenstraße 101',
            date, time: '18:00', endDate: date, endTime: '20:00', tags: ['#spieletreff'], type: 'special',
            source: 'bitcircus101', uid: 'fixture-weekly', recurring: true,
        });
        data.events.push(
            weekly(first, 'ABGESAGT: Wochenrunde'),
            weekly(plusDays(first, 7), 'Wochenrunde'),
            weekly(plusDays(first, 14), 'Wochenrunde'),
            weekly(plusDays(first, 21), 'Wochenrunde'),
        );
        const body = liteWith(data);
        expect(body, 'the generator must not bring scripts into the page').not.toMatch(/<script/i);
        await serveLite(page, body);
        await page.goto('/lite/');

        const lines = page.locator('ul.termine > li');
        // the fixture's five cards at bitcircus101, the cancelled date, the
        // series once — never a friend's calendar
        await expect(lines).toHaveCount(7);
        await expect(page.locator('ul.termine')).not.toContainText('Datenburg');
        const series = lines.filter({ hasText: 'Wochenrunde' });
        await expect(series).toHaveCount(2);

        const off = lines.filter({ has: page.locator('s') });
        await expect(off).toHaveCount(1);
        await expect(off).toHaveClass('cancelled');
        await expect(off).toContainText('Wochenrunde');
        await expect(off).toContainText('abgesagt');
        await expect(off).not.toContainText('ABGESAGT:');
        expect(await off.locator('s').evaluate((el) => getComputedStyle(el).textDecorationLine)).toContain('line-through');
        const colour = (loc) => loc.evaluate((el) => getComputedStyle(el).color);
        const accent = await page.evaluate(() => {
            const probe = document.createElement('span');
            probe.style.color = 'var(--accent)';
            document.body.append(probe);
            const c = getComputedStyle(probe).color;
            probe.remove();
            return c;
        });
        expect(await colour(off.locator('.when')), 'a cancelled date gives up the green').not.toBe(accent);

        const next = series.filter({ hasNot: page.locator('s') });
        const day = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'][
            new Date(`${plusDays(first, 7)}T12:00:00`).getDay()];
        await expect(next).toContainText(`jeden ${day}`);
        expect(await colour(next.locator('.when')), 'a date is the green marker').toBe(accent);

        // A phone gives the date a line of its own; wider screens keep one
        // line per entry, the dash between date and title.
        const when = await next.locator('.when').evaluate((el) => getComputedStyle(el).display);
        const sep = await next.locator('.sep').evaluate((el) => getComputedStyle(el).display);
        expect([when, sep]).toEqual(isMobile ? ['block', 'none'] : ['inline', 'inline']);

        // every event page the list links resolves (globalSetup built them)
        const pages = await page.locator('ul.termine a[href^="../e/"]').evaluateAll((as) => as.map((a) => a.href));
        expect(pages.length).toBe(5);
        for (const href of pages) expect((await page.request.get(href)).status(), href).toBe(200);
    });
});

// ─── Internal Links ──────────────────────────────────────────────────────────

test.describe('Internal links', () => {
    test('all internal links and <link>/manifest resources resolve', async ({ page }) => {
        const pagesToCheck = [
            '/', '/events.html', '/support.html', '/pinnwand.html',
            '/raum-nutzen.html', '/impressum-datenschutz.html',
            '/dankedankedanke.html', '/rss.html', '/status.html',
        ];
        const checked = new Set();
        const broken = [];

        // The events page renders its cards (with "→ details" links into the
        // generated e/<id>/ pages) from the fixture, so the crawl sees the same
        // ids globalSetup built — a real events-data.json in the checkout would
        // point at pages that do not exist here. Wait for the cards: before,
        // the link scan raced the render and never saw a card link at all.
        await useEventsFixture(page);

        for (const p of pagesToCheck) {
            await page.goto(p);
            if (p === '/events.html') {
                await expect(page.locator('.event-card').first()).toBeVisible();
            }
            const links = await page.locator('a[href]').evaluateAll((els) =>
                els
                    .map((el) => el.getAttribute('href'))
                    .filter((h) =>
                        h &&
                        !h.startsWith('http') &&
                        !h.startsWith('mailto:') &&
                        !h.startsWith('webcal:') &&
                        !h.startsWith('#') &&
                        !h.startsWith('tel:') &&
                        !h.endsWith('.ics') &&
                        !h.endsWith('.xml')
                    )
            );

            for (const href of links) {
                const clean = href.split('#')[0].split('?')[0];
                if (!clean || checked.has(clean)) continue;
                checked.add(clean);
                const res = await page.goto(clean);
                if (!res || res.status() >= 400) {
                    broken.push(`${p} → ${clean} (${res?.status() || 'no response'})`);
                }
            }
        }

        // <link href> resources + manifest-internal icons — a[href] above only
        // covers anchors, so favicon / apple-touch-icon / manifest / stylesheet
        // and the PWA icons referenced inside the manifest JSON went unchecked.
        // request.get probes each asset without navigating; serve.mjs strips ?v=.
        await page.goto('/');
        const resources = [];
        const linkHrefs = await page.locator('link[href]').evaluateAll((els) =>
            els
                .map((el) => el.getAttribute('href'))
                // canonical is absolute; the feed alternates are live-only
                // artifacts (feed.xml, pinnwand/feed.xml — built by CI), same
                // exemption as the a[href] scan above.
                .filter((h) => h && !h.startsWith('http') && !h.endsWith('.xml') && !h.endsWith('.ics'))
        );
        for (const h of linkHrefs) resources.push(new URL(h, page.url()).href);

        const manifestHref = await page
            .locator('link[rel="manifest"]')
            .getAttribute('href');
        const manifestUrl = new URL(manifestHref, page.url()).href;
        const manifest = await (await page.request.get(manifestUrl)).json();
        for (const icon of manifest.icons || []) {
            resources.push(new URL(icon.src, manifestUrl).href);
        }

        for (const url of resources) {
            if (checked.has(url)) continue;
            checked.add(url);
            const res = await page.request.get(url);
            if (!res || res.status() >= 400) {
                broken.push(`resource → ${url} (${res?.status() || 'no response'})`);
            }
        }

        expect(broken).toEqual([]);
    });
});

// ─── Accessibility ───────────────────────────────────────────────────────────

test.describe('Accessibility', () => {
    test('panel titles wrap at 320 px instead of being cut, and never cover the content', async ({ page }) => {
        // WCAG 1.4.10: at 320 CSS px (a phone, or 1280 px at 400 % zoom) a
        // heading must reflow, not lose its end to an ellipsis. One title is
        // stretched synthetically so the check does not hinge on today's copy.
        await page.setViewportSize({ width: 320, height: 568 });
        await page.goto('/index.html');
        const S = '.panel > h2:first-child, section.logo-slider > h2:first-child';
        await page.locator(S).first().evaluate((h) => { h.firstChild.textContent = 'ein sehr langer titel '.repeat(4); });
        const titles = await page.$$eval(S, (hs) => hs.map((h) => {
            const panel = h.parentElement.getBoundingClientRect(), r = h.getBoundingClientRect();
            const next = h.nextElementSibling.getBoundingClientRect();
            const half = parseFloat(getComputedStyle(h).lineHeight) / 2;
            return {
                text: h.textContent.trim().slice(0, 30),
                cut: h.scrollWidth - h.clientWidth,
                pastPanel: Math.round(r.right - panel.right),
                // first line centred on the top border, as the one-line design has it
                offBorder: Math.round(Math.abs(r.top + half - panel.top)),
                // the text's last line ends above the content (padding-bottom is
                // the title's own gap, so compare against its content box)
                coversNext: Math.round(r.bottom - parseFloat(getComputedStyle(h).paddingBottom) - next.top),
                lines: Math.round((r.height - parseFloat(getComputedStyle(h).paddingBottom)) / (2 * half)),
            };
        }));
        expect(titles.length).toBeGreaterThan(3);
        expect(titles[0].lines, 'the stretched title did not wrap').toBeGreaterThan(2);
        for (const t of titles) {
            expect(t.cut, `"${t.text}" is cut`).toBeLessThanOrEqual(0);
            expect(t.pastPanel, `"${t.text}" runs past its panel`).toBeLessThan(0);
            expect(t.offBorder, `"${t.text}" left the border line`).toBeLessThanOrEqual(1);
            expect(t.coversNext, `"${t.text}" covers the content below`).toBeLessThanOrEqual(0);
        }
    });

    test('aria-labels, alt texts and landmark roles', async ({ page, isMobile }) => {
        await page.goto('/');

        // Back-to-top at the top of the page: out of the tab order, not merely
        // transparent — an opacity-0 button is still a tab stop.
        const scrollTop = page.locator('.scroll-top');
        expect(await scrollTop.evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden');

        // Carousel buttons
        await expect(page.locator('.carousel-button.prev')).toHaveAttribute('aria-label');
        await expect(page.locator('.carousel-button.next')).toHaveAttribute('aria-label');

        // Nav landmark
        await expect(page.locator('nav[aria-label]')).toBeVisible();

        // The skip link has to move actual focus, not just scroll. A fragment
        // navigation moves the sequential-focus starting point but leaves
        // document.activeElement alone, so main.js focuses the target by hand —
        // untested until #54 touched that path, and the whole point of the link
        // is that the next Tab continues past the nav.
        await page.locator('.skip-link').focus();
        await page.keyboard.press('Enter');
        await expect.poll(
            () => page.evaluate(() => document.activeElement?.id ?? null),
            { message: 'the skip link did not move focus to the content' }
        ).toBe('main-content');

        // All images have alt
        const images = page.locator('img');
        const count = await images.count();
        expect(count).toBeGreaterThan(0);
        for (let i = 0; i < count; i++) {
            expect(await images.nth(i).getAttribute('alt')).not.toBeNull();
        }

        // Footer landmark
        await expect(page.locator('[role="contentinfo"]')).toBeVisible();

        // The funding status is a disclosure the keyboard can work: Enter
        // opens the popover above the bar and says so, Tab walks into it,
        // Escape closes it and hands the focus back, and leaving it backwards
        // closes it too — no open panel left behind off-screen.
        const fundingBar = page.locator('.footer__funding-bar');
        const fundingInfo = page.locator('#footer-funding-info');
        await fundingBar.focus();
        await page.keyboard.press('Enter');
        await expect(fundingInfo).toBeInViewport();
        await expect(fundingBar).toHaveAttribute('aria-expanded', 'true');
        await page.keyboard.press('Tab');
        await expect(fundingInfo.locator('a')).toBeFocused();
        // The link marks its focus the way it marks its hover: reverse video,
        // the popover's ink as its background.
        const ink = await fundingInfo.evaluate((el) => getComputedStyle(el).color);
        await expect.poll(() => fundingInfo.locator('a').evaluate((el) => getComputedStyle(el).backgroundColor),
            { message: 'the popover link shows no reverse video on focus' }).toBe(ink);
        await page.keyboard.press('Escape');
        await expect(fundingInfo).toBeHidden();
        await expect(fundingBar).toBeFocused();
        await expect(fundingBar).toHaveAttribute('aria-expanded', 'false');
        await page.keyboard.press('Enter');
        await expect(fundingInfo).toBeInViewport();
        await page.keyboard.press('Shift+Tab');
        await expect(fundingInfo).toBeHidden();
        // Escape belongs to the innermost thing open. With the phone menu open
        // as well, the popover's Escape stops there — it must not also reach
        // the menu's handler, which would close the menu and pull the focus
        // up to the hamburger.
        if (isMobile) {
            await page.locator('#menu-toggle').click();
            await expect(page.locator('#main-nav')).toHaveClass(/active/);
            await fundingBar.focus();
            await page.keyboard.press('Enter');
            await page.keyboard.press('Escape');
            await expect(fundingInfo).toBeHidden();
            await expect(fundingBar).toBeFocused();
            await expect(page.locator('#main-nav')).toHaveClass(/active/);
            await page.keyboard.press('Escape');
            await expect(page.locator('#main-nav')).not.toHaveClass(/active/);
        }

        // At the very end the footer scrolls in under the fixed button: it
        // must not cover a control there — on a desktop the funding status
        // at the bar's right end, on a phone the footer links above it.
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await page.waitForTimeout(100); // the lift is placed on the next frame
        expect(await page.evaluate(() => {
            const btn = document.querySelector('.scroll-top');
            const r = btn.getBoundingClientRect();
            return [...document.querySelectorAll('a[href], button, input, summary')]
                .filter((el) => el !== btn && [...el.getClientRects()].some((q) =>
                    q.left < r.right && q.right > r.left && q.top < r.bottom && q.bottom > r.top))
                .map((el) => el.className || el.textContent.trim());
        }), 'back-to-top covers a control at the page end').toEqual([]);
        // The page can change height without a scroll event (/events
        // re-renders on a filter toggle and every 30 s): the lift has to
        // follow, or the button hangs in mid-air once the footer is gone.
        await page.evaluate(() => {
            const pad = document.createElement('div');
            pad.className = 'test-pad';
            pad.innerHTML = 'x<br>'.repeat(200);
            document.querySelector('main').append(pad);
        });
        await page.waitForTimeout(100);
        expect(await page.evaluate(() => {
            const bar = document.querySelector('.footer__bar').getBoundingClientRect();
            const btn = document.querySelector('.scroll-top').getBoundingClientRect();
            const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
            return { barBelow: bar.top >= innerHeight, gap: Math.round(innerHeight - btn.bottom - 1.25 * rem) };
        }), 'back-to-top kept its lift after the page grew under it').toEqual({ barBelow: true, gap: 0 });
        await page.evaluate(() => document.querySelector('.test-pad').remove());

        // Back-to-top, now that the footer is in view: it reaches the tab
        // order, and on Enter it jumps (reduced motion: no smooth scroll) and
        // hands the focus to the content — the button fades out under it.
        await expect(scrollTop).toHaveClass(/visible/);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await scrollTop.focus();
        await page.keyboard.press('Enter');
        expect(await page.evaluate(() => window.scrollY), 'reduced motion still scrolled smoothly').toBe(0);
        await expect.poll(
            () => page.evaluate(() => document.activeElement?.id ?? null),
            { message: 'back-to-top left the focus on the fading button' }
        ).toBe('main-content');
        await page.emulateMedia({ reducedMotion: null });

        // Keyboard focus must stay visible on form controls: no outline:none
        // may swallow the global :focus-visible ring (the ascii editor is the
        // one form control that always exists without CI-generated data)
        await page.goto('/ascii/');
        // No main.js on the hidden pages, so the skip link has to work on its
        // own: a focusable target (tabindex="-1") takes the focus natively on
        // the fragment navigation.
        const activeId = () => page.evaluate(() => document.activeElement?.id ?? null);
        await page.locator('.skip-link').focus();
        await page.keyboard.press('Enter');
        await expect.poll(activeId, { message: '/ascii/: the skip link did not move focus to the content' })
            .toBe('main-content');
        const editor = page.locator('#ascii-editor');
        await expect(editor).toBeVisible();
        await editor.focus();
        expect(await editor.evaluate((el) => el.matches(':focus-visible'))).toBe(true);
        expect(await editor.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');

        // Same page, so no extra navigation: the chrome links are 15-23px of ink
        // and carry the zone instead. Named one by one because the page has
        // exactly three links — a sweep would be ceremony. (The skip link is
        // off-screen until focused, which is the whole point of it.)
        //
        // Height 44, width 24: the CSS grows these zones vertically only, so the
        // width is however wide the words happen to render. Asserting 44 there
        // pinned a number the stylesheet does not control — "github" is 48px in
        // a local monospace and 40px in CI's, and the gate failed on the font
        // rather than on anything being hard to hit. 24 is the WCAG floor and
        // is what these actually have to clear.
        await expectHitZones(page, [
            ['.ascii-playground__home', 24, 44],
            ['.ascii-playground__foot a[href*="impressum"]', 24, 44],
            ['.ascii-playground__foot a[href*="github"]', 24, 44],
        ]);

        // /chat/: the skip link lands on the content — and does not count as a
        // click outside the cards, which closes the page. The closing class is
        // set synchronously in the click handler, so it is read once, at once:
        // a retrying assertion would wait out the navigation that closing
        // schedules and pass on the homepage's body.
        await page.goto('/chat/');
        await page.locator('.skip-link').focus();
        await page.keyboard.press('Enter');
        expect(await page.locator('body').evaluate((b) => b.classList.contains('chat-page--closing')),
            '/chat/: the skip link counted as a click outside the cards').toBe(false);
        await expect.poll(activeId, { message: '/chat/: the skip link did not move focus to the content' })
            .toBe('main-content');
    });
});

// ─── Light Theme Toggle (◐ invert) ───────────────────────────────────────────

test.describe('Light theme toggle', () => {
    test('toggles data-theme, persists across reload, inverts the page', async ({ page, context }) => {
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));

        // Desktop viewport so the nav toggle isn't inside the collapsed mobile menu
        await page.setViewportSize({ width: 1280, height: 800 });
        await context.clearCookies();
        await page.goto('/');
        await page.evaluate(() => { try { localStorage.removeItem('bc.theme'); } catch (e) {} });
        await page.reload();

        const toggle = page.locator('#theme-toggle');
        // A nav control: the claim is that it can be reached without scrolling,
        // which toBeVisible() does not check (see the utility-cluster test).
        await expect(toggle).toBeInViewport();
        await expect(toggle).toHaveAttribute('aria-pressed', 'false');

        // Discriminating signal: the actual painted body background flips
        // between dark (sum < 60) and light (sum > 600), not just a token name.
        const bgSum = () => page.evaluate(() => {
            const [r, g, b] = getComputedStyle(document.body)
                .backgroundColor.match(/\d+/g).map(Number);
            return r + g + b;
        });
        expect(await bgSum()).toBeLessThan(60);

        // Switch to light: attribute, localStorage, aria-pressed all flip…
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
        expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
        expect(await page.evaluate(() => localStorage.getItem('bc.theme'))).toBe('light');
        // …and the light token block is actually painted
        expect(await bgSum()).toBeGreaterThan(600);

        // Persists across reload without flashing back to dark (no-flash head script)
        await page.reload();
        expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
        await expect(page.locator('#theme-toggle')).toHaveAttribute('aria-pressed', 'true');
        expect(await bgSum()).toBeGreaterThan(600);

        // Toggle back to dark
        await page.locator('#theme-toggle').click();
        await expect(page.locator('#theme-toggle')).toHaveAttribute('aria-pressed', 'false');
        expect(await page.evaluate(() => localStorage.getItem('bc.theme'))).toBe('dark');
        expect(await page.evaluate(() => document.documentElement.dataset.theme || '')).toBe('');
        expect(await bgSum()).toBeLessThan(60);

        expect(errors).toEqual([]);
    });
});
