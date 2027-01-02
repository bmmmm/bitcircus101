// main.js – Modular Navigation, Carousel & Map functionality
(function () {
  "use strict";

  // =============================================================================
  // Utility Functions
  // =============================================================================
  const utils = {
    // Add event listener with error handling
    addEventListenerSafe: (element, event, handler, options = {}) => {
      if (element && typeof handler === "function") {
        element.addEventListener(event, handler, options);
        return true;
      }
      return false;
    },

    // Prevent default and stop propagation
    preventDefaultAndStop: (e) => {
      e.preventDefault();
      e.stopPropagation();
    },
  };

  // Single source of truth for all JS-driven motion (carousel auto-rotate).
  // The light/dark toggle is purely visual and does not affect motion.
  function prefersReducedMotion() {
    return !!(
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  }

  // Move the keyboard focus to something that is not a tab stop by itself (a
  // landmark, a section): tabindex="-1" once, then focus. preventScroll when
  // the caller already runs the scroll it wants.
  function focusTarget(el, preventScroll) {
    if (!el) return;
    if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: !!preventScroll });
  }

  // Site root, from this script's own address: the generated pages (/e/<id>/,
  // /calendar/) carry the same footer from a deeper directory.
  const SITE_ROOT = new URL(".", document.currentScript.src).href;

  // events-data.json, fetched once per page for the preview and the footer.
  let eventsData = null;
  function loadEventsData() {
    if (!eventsData) {
      eventsData = fetch(SITE_ROOT + "events-data.json")
        .then((res) => (res.ok ? res.json() : Promise.reject()));
    }
    return eventsData;
  }

  // =============================================================================
  // Navigation Module
  // =============================================================================
  const Navigation = {
    init() {
      const menuToggle = document.getElementById("menu-toggle");
      const mainNav = document.getElementById("main-nav");

      if (!mainNav) return;

      Navigation.markCurrentPage(mainNav);
      Navigation.bindHashUpdates();
      Navigation.trackHeaderHeight(mainNav);

      if (!menuToggle) return;

      const closeMenu = (returnFocus) => {
        if (!mainNav.classList.contains("active")) return;
        mainNav.classList.remove("active");
        menuToggle.setAttribute("aria-expanded", "false");
        if (returnFocus) menuToggle.focus();
      };

      utils.addEventListenerSafe(menuToggle, "click", () => {
        const expanded = mainNav.classList.toggle("active");
        menuToggle.setAttribute("aria-expanded", String(expanded));
      });

      // Close mobile menu with Escape, return focus to toggle
      utils.addEventListenerSafe(document, "keydown", (e) => {
        if (e.key === "Escape") closeMenu(true);
      });

      // Close it after picking an entry too. Same-page hash links ("/wir",
      // "/kontakt") never reload, so without this the open menu — 313px tall on a
      // phone — stays parked over the very section it just jumped to, and the tap
      // reads as dead. Closing first also lets the browser land the anchor under
      // the collapsed header, which is what scroll-padding-top is sized for.
      // No focus() here: the reader should end up at the target, not back up top.
      utils.addEventListenerSafe(mainNav, "click", (e) => {
        if (e.target.closest("ul.nav__links a")) closeMenu(false);
      });
    },

    /**
     * Publish the sticky header's real height as --nav-height, so
     * scroll-padding-top can clear it (see the rule in style.css).
     *
     * Deliberately skipped while the menu is open: that state is transient and
     * ~300px tall, and an anchor jump must be measured against the header the
     * reader lands under, not the one they just tapped through. Because the
     * open state never publishes, the value in play during a menu click is
     * still the closed one — which is exactly what the jump needs.
     */
    trackHeaderHeight(mainNav) {
      const header = document.querySelector("header");
      if (!header) return;

      const publish = () => {
        if (mainNav.classList.contains("active")) return;
        document.documentElement.style.setProperty(
          "--nav-height",
          header.offsetHeight + "px",
        );
      };

      publish();
      if ("ResizeObserver" in window) {
        new ResizeObserver(publish).observe(header);
      } else {
        utils.addEventListenerSafe(window, "resize", publish);
      }
    },

    /**
     * Map pathname to a logical HTML filename (root → index.html).
     *
     * Clean URLs are the production form: the host 308-redirects
     * /events.html → /events, so the address bar reads "/events" and this has to
     * resolve it back to "events.html". While it did not, every clean URL fell
     * through to "index.html" — and on "index.html" the matcher below picks the
     * homepage's own "/wir" link. Result: the green marker sat on "wir" on
     * /events, /support and /raum-nutzen, i.e. on the live site but never
     * locally, where the server hands out real .html files.
     *
     * A trailing slash stays a directory index (/lite/, /ascii/, /chat/,
     * /kiosk/), which is why it is answered before the split — "/lite/" must
     * become index.html, not lite.html.
     */
    normalizePageFile(pathname) {
      if (!pathname || pathname === "/") return "index.html";
      // A nested directory index (/e/<id>/, /calendar/) is its own page: mapping
      // it to "index.html" would hand the marker to the homepage's "/wir" link.
      if (/\/$/.test(pathname)) {
        const dirs = pathname.split("/").filter(Boolean);
        return dirs.length ? dirs[dirs.length - 1].toLowerCase() + "/index.html" : "index.html";
      }
      const parts = pathname.split("/").filter(Boolean);
      const last = parts[parts.length - 1] || "";
      if (!last) return "index.html";
      if (/\.html?$/i.test(last)) return last.toLowerCase();
      return last.toLowerCase() + ".html";
    },

    /**
     * Set aria-current and nav__link--current by resolving each nav href against
     * the current URL (works with / vs /index.html and subdirectory deploys).
     */
    markCurrentPage(mainNav) {
      const links = mainNav.querySelectorAll("ul li a[href]");
      if (!links.length) return;

      const here = window.location;
      const hereFile = Navigation.normalizePageFile(here.pathname);
      const hereHash = (here.hash || "").toLowerCase();

      links.forEach((a) => {
        a.removeAttribute("aria-current");
        a.classList.remove("nav__link--current");
      });

      // A hash naming a homepage teaser (#raum → data-nav="raum-nutzen.html")
      // belongs to the entry the scroll-spy lights there, not to /wir. Only the
      // visual class: that link leads to another page, so it is not "current".
      if (hereFile === "index.html" && hereHash.length > 1) {
        const section = document.getElementById(hereHash.slice(1));
        const page = section && section.getAttribute("data-nav");
        const teased = page && mainNav.querySelector(`ul li a[href="${page}"]`);
        if (teased) {
          teased.classList.add("nav__link--current");
          return;
        }
      }

      for (let i = 0; i < links.length; i++) {
        const a = links[i];
        const raw = a.getAttribute("href");
        if (!raw) continue;

        let resolved;
        try {
          resolved = new URL(raw, here.href);
        } catch (e) {
          continue;
        }

        const linkFile = Navigation.normalizePageFile(resolved.pathname);
        if (linkFile !== hereFile) continue;

        if (hereFile === "index.html") {
          const rawLower = raw.toLowerCase();
          if (hereHash === "#contact") {
            if (!rawLower.includes("#contact")) continue;
          } else {
            if (rawLower.includes("#contact")) continue;
            if (!rawLower.includes("#about")) continue;
          }
        }

        a.setAttribute("aria-current", "page");
        a.classList.add("nav__link--current");
        return;
      }
    },

    /** Re-run when only the hash changes on index.html (in-page anchors). */
    bindHashUpdates() {
      if (Navigation.normalizePageFile(window.location.pathname) !== "index.html") {
        return;
      }
      window.addEventListener("hashchange", () => {
        const mainNav = document.getElementById("main-nav");
        if (!mainNav) return;
        Navigation.markCurrentPage(mainNav);
      });
    },
  };

  // =============================================================================
  // Carousel Module
  // =============================================================================
  const Carousel = {
    config: {
      autoRotateInterval: 5000,
      resetDelay: 8000,
      touchThreshold: 50,
    },

    state: {
      current: 0,
      autoRotateInterval: null,
      isAutoRotateEnabled: true,
      // Two reasons to hold still, each its own flag: the pointer is over the
      // photos, or the keyboard focus is inside the controls (a slide must not
      // change under a focused dot). A resume from one never overrides the other.
      hoverHeld: false,
      focusHeld: false,
      startX: 0,
    },

    elements: {
      carousel: null,
      items: null,
      dots: null,
      container: null,
      prevButton: null,
      nextButton: null,
      toggleButton: null,
    },

    init() {
      this.elements.carousel = document.querySelector(".carousel");
      if (!this.elements.carousel) return;

      this.cacheElements();
      this.bindEvents();
      this.showSlide(this.state.current);
      this.applyMotionPreference();
    },

    // Auto-rotate only when the user hasn't asked for reduced motion.
    // Safe on pages without a carousel.
    applyMotionPreference() {
      if (!this.elements.carousel) return;
      if (prefersReducedMotion()) {
        this.state.isAutoRotateEnabled = false;
        this.stopAutoRotate();
      } else {
        this.state.isAutoRotateEnabled = true;
        this.startAutoRotate();
      }
      // Keep the toggle button in sync with the resolved state, else calm mode shows
      // a "pause" glyph while frozen and the first click starts motion instead of pausing.
      this.syncToggleUI();
    },

    cacheElements() {
      const { carousel } = this.elements;
      this.elements.items = carousel.querySelectorAll(".carousel-item");
      this.elements.dots = document.querySelectorAll(".dot");
      this.elements.container = carousel.parentElement;
      this.elements.prevButton = this.elements.container?.querySelector(
        ".carousel-button.prev",
      );
      this.elements.nextButton = this.elements.container?.querySelector(
        ".carousel-button.next",
      );
      this.elements.toggleButton =
        this.elements.container?.querySelector(".carousel-toggle");
    },

    bindEvents() {
      this.bindButtonEvents();
      this.bindDotEvents();
      this.bindTouchEvents();
      this.bindKeyboardEvents();
      this.bindVisibilityEvents();
    },

    // Arrow keys step the slides from anywhere inside the region — a focused
    // dot follows the slide it now stands for, so the ring does not sit on
    // the dot of a photo that is no longer showing.
    bindKeyboardEvents() {
      const { container, dots } = this.elements;
      utils.addEventListenerSafe(container, "keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        // A modifier makes it someone else's shortcut — Alt+Left is "back",
        // Shift+Arrow selects — so it passes through untouched.
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        e.preventDefault();
        if (e.key === "ArrowLeft") this.prevSlide();
        else this.nextSlide();
        this.resetAutoRotateIfEnabled();
        if (document.activeElement && document.activeElement.classList.contains("dot")) {
          dots[this.state.current].focus();
        }
      });
    },

    bindButtonEvents() {
      const { prevButton, nextButton, toggleButton } = this.elements;

      utils.addEventListenerSafe(prevButton, "click", (e) => {
        utils.preventDefaultAndStop(e);
        this.prevSlide();
        this.resetAutoRotateIfEnabled();
      });

      utils.addEventListenerSafe(nextButton, "click", (e) => {
        utils.preventDefaultAndStop(e);
        this.nextSlide();
        this.resetAutoRotateIfEnabled();
      });

      utils.addEventListenerSafe(toggleButton, "click", (e) => {
        utils.preventDefaultAndStop(e);
        this.toggleAutoRotate();
      });
    },

    bindDotEvents() {
      this.elements.dots.forEach((dot, index) => {
        utils.addEventListenerSafe(dot, "click", (e) => {
          utils.preventDefaultAndStop(e);
          this.showSlide(index);
          this.resetAutoRotateIfEnabled();
        });
      });
    },

    bindTouchEvents() {
      const { carousel } = this.elements;

      utils.addEventListenerSafe(carousel, "touchstart", (e) => {
        this.state.startX = e.touches[0].clientX;
      }, { passive: true });

      utils.addEventListenerSafe(carousel, "touchend", (e) => {
        if (!e.changedTouches.length) return;
        const endX = e.changedTouches[0].clientX;
        const deltaX = this.state.startX - endX;

        if (Math.abs(deltaX) > this.config.touchThreshold) {
          if (deltaX > 0) {
            this.nextSlide();
          } else {
            this.prevSlide();
          }
          this.resetAutoRotateIfEnabled();
        }
      }, { passive: true });
    },

    bindVisibilityEvents() {
      const { carousel, container } = this.elements;

      // Pause on hover
      utils.addEventListenerSafe(carousel, "mouseenter", () => {
        this.state.hoverHeld = true;
        this.stopAutoRotate();
      });
      utils.addEventListenerSafe(carousel, "mouseleave", () => {
        this.state.hoverHeld = false;
        this.resume();
      });

      // Pause while the keyboard focus is inside the region. Only a visible
      // focus holds: Chromium focuses a button on click and on tap too, and a
      // pointer user who clicked "next" must not freeze the strip. Checked on
      // every focus move inside, so a Tab after a click starts the hold; a
      // leave (relatedTarget outside) ends it.
      utils.addEventListenerSafe(container, "focusin", (e) => {
        if (this.state.focusHeld || !e.target.matches(":focus-visible")) return;
        this.state.focusHeld = true;
        this.stopAutoRotate();
      });
      utils.addEventListenerSafe(container, "focusout", (e) => {
        if (container.contains(e.relatedTarget)) return;
        this.state.focusHeld = false;
        this.resume();
      });

      // Pause when tab is not visible
      utils.addEventListenerSafe(document, "visibilitychange", () => {
        if (document.hidden) this.stopAutoRotate();
        else this.resume();
      });
    },

    showSlide(index) {
      const { items, dots } = this.elements;
      if (index < 0 || index >= items.length) return;

      items.forEach((item, i) => item.classList.toggle("active", i === index));
      dots.forEach((dot, i) => {
        const on = i === index;
        dot.classList.toggle("active", on);
        // Expose the active slide to assistive tech (dots are real buttons now).
        if (on) dot.setAttribute("aria-current", "true");
        else dot.removeAttribute("aria-current");
      });
      this.state.current = index;
    },

    nextSlide() {
      const nextIndex = (this.state.current + 1) % this.elements.items.length;
      this.showSlide(nextIndex);
    },

    prevSlide() {
      const prevIndex =
        (this.state.current - 1 + this.elements.items.length) %
        this.elements.items.length;
      this.showSlide(prevIndex);
    },

    startAutoRotate() {
      this.stopAutoRotate();
      this.state.autoRotateInterval = setInterval(() => {
        this.nextSlide();
      }, this.config.autoRotateInterval);
    },

    stopAutoRotate() {
      if (this.state.autoRotateInterval) {
        clearInterval(this.state.autoRotateInterval);
        this.state.autoRotateInterval = null;
      }
    },

    // Start the rotation only when nothing holds it — and not when it is
    // already running, which would reset its phase.
    resume() {
      const s = this.state;
      if (!s.isAutoRotateEnabled || s.hoverHeld || s.focusHeld || document.hidden) return;
      if (s.autoRotateInterval) return;
      this.startAutoRotate();
    },

    resetAutoRotateIfEnabled() {
      if (this.state.isAutoRotateEnabled) {
        this.stopAutoRotate();
        setTimeout(() => this.resume(), this.config.resetDelay);
      }
    },

    toggleAutoRotate() {
      this.state.isAutoRotateEnabled = !this.state.isAutoRotateEnabled;
      this.syncToggleUI();
      // Back on goes through resume(): pressing play by keyboard happens with
      // the focus inside the region, and that focus still holds the strip.
      if (this.state.isAutoRotateEnabled) this.resume();
      else this.stopAutoRotate();
    },

    // Reflect isAutoRotateEnabled on the toggle button + container. Guarded so it is
    // safe on pages where the carousel has no toggle button.
    syncToggleUI() {
      const { toggleButton } = this.elements;
      const playing = this.state.isAutoRotateEnabled;
      if (toggleButton) {
        // ︎ forces text presentation — keeps the glyphs monochrome.
        toggleButton.innerHTML = playing ? "⏸︎" : "▶︎";
        const label = playing ? "Auto-Rotate pausieren" : "Auto-Rotate starten";
        toggleButton.setAttribute("aria-label", label);
        toggleButton.setAttribute("title", label);
      }
    },
  };

  // =============================================================================
  // Map Module
  // =============================================================================
  const MapHandler = {
    init() {
      const showMapBtn = document.getElementById("show-map-btn");
      const mapContainer = document.getElementById("osm-map-container");
      const osmMap = document.getElementById("osm-map");

      if (!showMapBtn || !mapContainer || !osmMap) return;

      utils.addEventListenerSafe(showMapBtn, "click", () => {
        this.toggleMap(showMapBtn, mapContainer, osmMap);
      });

      // The keyboard twin of the hover colour-in. CSS cannot carry it: a Tab
      // into the frame puts the focus inside the embedded document, and the
      // <iframe> then matches neither :focus nor :focus-within. What the
      // page does see is its own window losing the focus to the frame.
      window.addEventListener("blur", () => {
        osmMap.classList.toggle("focused", document.activeElement === osmMap);
      });
      window.addEventListener("focus", () => osmMap.classList.remove("focused"));

      // Clicking anywhere on the card (outside the open map area) triggers the button
      const card = showMapBtn.closest(".location-card");
      if (card) {
        utils.addEventListenerSafe(card, "click", (e) => {
          if (showMapBtn.contains(e.target)) return;
          if (mapContainer.contains(e.target)) return;
          this.toggleMap(showMapBtn, mapContainer, osmMap);
        });
      }
    },

    toggleMap(button, container, iframe) {
      if (!iframe.src.includes("openstreetmap.org")) {
        iframe.src =
          "https://www.openstreetmap.org/export/embed.html?bbox=7.057943344116212%2C50.72276418262858%2C7.12090015411377%2C50.75828718705439&layer=mapnik&marker=50.74052905321277%2C7.08942174911499";
      }

      const isVisible = !container.classList.contains("hidden");
      container.classList.toggle("hidden");
      // The visible text says the state (laden / schließen), so there is no
      // aria-expanded on top: a screen reader would announce it twice.
      button.textContent = isVisible ? "[ karte laden ]" : "[ karte schließen ]";

      if (!isVisible) {
        setTimeout(() => {
          container.scrollIntoView({
            behavior: prefersReducedMotion() ? "auto" : "smooth",
            block: "center",
          });
        }, 100);
      }
    },
  };

  // =============================================================================
  // Accessibility Module
  // =============================================================================
  const Accessibility = {
    init() {
      this.setupAnchorExtras();
      this.setupNavHighlight();
      this.handleImageErrors();
    },

    setupAnchorExtras() {
      utils.addEventListenerSafe(document, "click", (e) => {
        const anchor = e.target.closest('a[href^="#"]');
        if (!anchor) return;
        const href = anchor.getAttribute("href");
        // A bare "#" is not a valid selector — querySelector("#") throws a SyntaxError.
        if (href.length < 2) return;

        // NO preventDefault. This used to swallow the navigation and redo it
        // with scrollIntoView + pushState, which cost the one visual "you are
        // here" confirmation the page has: pushState does not update :target,
        // so `section:target > h2 { text-decoration: underline }` fired only
        // for people who pasted a URL, never for people who clicked (#54).
        //
        // Nothing is lost by letting the browser do it. Measured on
        // /pinnwand.html: the native jump lands #aufhaengen 24px clear of the
        // sticky header, because `scroll-padding-top` on html (style.css)
        // already handles that clearance — and the smooth scrolling this
        // handler was named for is gone anyway (`behavior: "auto"`).
        if (anchor.classList.contains("skip-link")) {
          // A fragment navigation moves the sequential-focus starting point but
          // does not focus the target, so the next Tab would stay in the nav —
          // which is the one thing a skip link exists to prevent.
          focusTarget(document.querySelector(href));
        }
        // Section anchor: share or copy URL
        if (anchor.classList.contains("section-anchor")) {
          // anchor.href, not location.href: without preventDefault the address
          // bar still holds the OLD url while this handler runs, so reading
          // location here would share the previously visited section.
          const url = anchor.href;
          if (navigator.share) {
            navigator.share({ url }).catch(() => {});
          } else if (navigator.clipboard) {
            navigator.clipboard.writeText(url).then(() => {
              const orig = anchor.textContent;
              anchor.textContent = "✓";
              setTimeout(() => { anchor.textContent = orig; }, 1200);
            }).catch(() => {});
          }
        }
      });
    },

    setupNavHighlight() {
      if (!("IntersectionObserver" in window)) return;
      const mainNav = document.getElementById("main-nav");
      // Build map of hash → nav link (handles both "#id" and "page.html#id")
      const navLinks = {};
      document.querySelectorAll("nav a[href*='#']").forEach(link => {
        const parts = link.getAttribute("href").split("#");
        if (parts[1]) navLinks["#" + parts[1]] = link;
      });
      const observed = document.querySelectorAll("section[id]");
      if (!observed.length) return;
      // A homepage teaser whose nav entry leads to its own page (/termine →
      // events.html) names that page in data-nav: the entry lights up while the
      // teaser is read, and the click still goes to the full page.
      observed.forEach(s => {
        const page = s.getAttribute("data-nav");
        const link = page && mainNav && mainNav.querySelector(`ul li a[href="${page}"]`);
        if (link) navLinks["#" + s.id] = link;
      });

      // Links the spy manages (those mapping to an observed section).
      const spied = [];
      observed.forEach(s => {
        const l = navLinks["#" + s.id];
        if (l && spied.indexOf(l) === -1) spied.push(l);
      });
      if (!spied.length) return;

      // EVERY section is observed, not just the ones the nav points at. The spy
      // has to know it has left "kontakt" even when the section it entered —
      // the hero, Freund*innen — has no nav entry of its own.
      // While only the mapped ones were watched, the "nothing in view" branch ran
      // for the whole 1400px between #about and #contact and re-ran
      // markCurrentPage, which on the homepage always resolves to /wir: the
      // highlight sat on "wir" while the reader was three sections further down,
      // and a click on /kontakt flickered back to /wir mid-scroll.
      const order = Array.prototype.slice.call(observed);
      const visible = new Set();
      const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
          if (entry.isIntersecting) visible.add(entry.target);
          else visible.delete(entry.target);
        });

        // Nothing in the band at all (above the first section, below the last):
        // fall back to the page marker rather than blanking the nav.
        if (!visible.size) {
          if (mainNav) Navigation.markCurrentPage(mainNav);
          return;
        }

        // Of the sections in the band, the one being read is the one that started
        // last — i.e. the last in document order, which the DOM already answers
        // without re-measuring any geometry. Sections without a nav entry resolve
        // to no link, which clears the highlight: the honest answer for the hero
        // and for Freund*innen.
        let current = null;
        for (let i = order.length - 1; i >= 0; i--) {
          if (visible.has(order[i])) { current = order[i]; break; }
        }
        const active = navLinks["#" + current.id];

        // markCurrentPage owns aria-current (the stable page marker); the spy only
        // drives the visual class.
        spied.forEach(l => l.classList.toggle("nav__link--current", l === active));
      }, { rootMargin: "-10% 0px -75% 0px" });

      observed.forEach(s => observer.observe(s));
    },

    handleImageErrors() {
      utils.addEventListenerSafe(
        document,
        "error",
        (e) => {
          if (e.target.matches("img")) {
            e.target.classList.add("hidden");
          }
        },
        true,
      );
    },
  };

  // =============================================================================
  // Spatial Navigation — "nerd mode"
  // w/a/s/d move the focus to the nearest focusable element in that direction.
  // A layer on top: Tab keeps its order, the arrows keep scrolling, Enter still
  // follows the link. The mode shows as the accent focus ring (html[data-spatnav],
  // style.css), a ▶ beside the focus and "-- WASD --" in the footer modeline;
  // it ends after idleMs
  // without a key, on Escape or on a pointer — the focus stays where it is.
  // Single-letter shortcuts need an off switch (WCAG 2.1.4): the footer line
  // carries it, stored in BC.storage. Touch-only devices get neither.
  // =============================================================================
  const SpatialNav = {
    config: { idleMs: 5000 },
    DIRS: { w: "up", a: "left", s: "down", d: "right" },
    SELECTOR: "a[href], button, input, select, textarea, summary, [tabindex]",
    // Inputs that take no letters: a cursor may land on them and move on.
    KEYLESS: /^(checkbox|radio|button|submit|reset|image|file|range|color)$/,
    timer: null,
    modeline: null,
    restingText: "",
    enabled: true,
    cursor: null,

    init() {
      // No hover pointer, no keyboard to speak of: no listeners, and the
      // footer line stays hidden — no shortcut live without its switch.
      if (!window.matchMedia || !window.matchMedia("(any-hover: hover)").matches) return;
      const KEY = BC.storage.KEYS.WASD;
      this.enabled = BC.storage.get(KEY) !== "off";
      const hint = document.querySelector(".footer__keys");
      if (hint) {
        hint.hidden = false;
        const toggle = hint.querySelector(".footer__keys-toggle");
        toggle.setAttribute("aria-pressed", String(this.enabled));
        utils.addEventListenerSafe(toggle, "click", () => {
          this.enabled = !this.enabled;
          BC.storage.set(KEY, this.enabled ? "on" : "off");
          toggle.setAttribute("aria-pressed", String(this.enabled));
          if (!this.enabled) this.exit();
        });
      }
      utils.addEventListenerSafe(document, "keydown", (e) => this.onKey(e));
      // Escape in the capture phase: a component that keeps the key to itself
      // (the open funding popover stops it) must not keep the mode alive.
      utils.addEventListenerSafe(document, "keydown", (e) => {
        if (e.key === "Escape") this.exit();
      }, true);
      utils.addEventListenerSafe(document, "pointerdown", () => this.exit());
      // Tab during the mode moves the focus too; a resize moves the target,
      // and so does content loading in above it (the page grows or shrinks).
      utils.addEventListenerSafe(document, "focusin", () => this.placeCursor());
      utils.addEventListenerSafe(window, "resize", () => this.placeCursor());
      if (window.ResizeObserver) new ResizeObserver(() => this.placeCursor()).observe(document.body);
    },

    // A field where w/a/s/d are letters, not directions.
    isTyping(el) {
      if (!el || !el.matches) return false;
      if (el.isContentEditable || el.matches("textarea, select")) return true;
      return el.matches("input") && !this.KEYLESS.test(el.type);
    },

    onKey(e) {
      if (!this.enabled) return;
      const dir = this.DIRS[String(e.key).toLowerCase()];
      if (!dir) return;
      // A modifier makes it someone else's shortcut (Ctrl+S, Cmd+W); a held key
      // would race through the page; a field is for typing.
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.repeat || e.isComposing || e.defaultPrevented) return;
      if (this.isTyping(e.target)) return;
      e.preventDefault();
      const active = document.activeElement;
      const from = this.isCandidate(active) ? active : null;
      const next = from ? this.nearest(from, dir) : this.start(active);
      // A pinned target is on screen already: focus() would scroll the page to
      // where the sticky header would sit unstuck.
      if (next) next.focus(this.pinned(next) ? { preventScroll: true } : undefined);
      this.arm();
    },

    // Document-space box, or null for anything not really on the page:
    // display:none (0×0), .sr-only (1×1), the skip link parked at top:-100px.
    box(el) {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null;
      const top = r.top + window.scrollY, left = r.left + window.scrollX;
      if (top + r.height <= 0 || left + r.width <= 0) return null;
      if (!this.shown(el)) return null;
      return { top, left, bottom: top + r.height, right: left + r.width };
    },

    // Boxed but refusing the focus, so the cursor would stick on it: the
    // content of a closed <details> (Chromium keeps its box, checkVisibility
    // says no) and the faded-out scroll-top button (visibility:hidden).
    shown(el) {
      if (el.checkVisibility) return el.checkVisibility({ visibilityProperty: true });
      return getComputedStyle(el).visibility !== "hidden";
    },

    // Inside the sticky header or a fixed button: on screen wherever the page
    // is, so in document space always just above or below the content.
    pinned(el) {
      for (let n = el; n && n !== document.body; n = n.parentElement) {
        const p = getComputedStyle(n).position;
        if (p === "sticky" || p === "fixed") return true;
      }
      return false;
    },

    // A text field is never a target: the cursor would land in it and every
    // further w/a/s/d would be typed. Tab still reaches it.
    usable(el) {
      return el.tabIndex >= 0 && !el.disabled && !this.isTyping(el);
    },

    // Whether a viewport rect lies on a stop other than el (or around it).
    crowds(g, el) {
      const dx = window.scrollX, dy = window.scrollY;
      return this.candidates().some(({ el: o, r }) =>
        o !== el && !o.contains(el) && !el.contains(o) &&
        r.left - dx < g.right && r.right - dx > g.left && r.top - dy < g.bottom && r.bottom - dy > g.top);
    },

    candidates() {
      const out = [];
      document.querySelectorAll(this.SELECTOR).forEach((el) => {
        if (!this.usable(el)) return;
        const r = this.box(el);
        if (r) out.push({ el, r });
      });
      return out;
    },

    isCandidate(el) {
      return !!el && el !== document.body && el !== document.documentElement &&
        el.matches(this.SELECTOR) && this.usable(el) && !!this.box(el);
    },

    // Where the cursor appears when the focus is on no stop: the first one on
    // screen inside the focused element (<main> after the skip link), else the
    // first on screen at all — with the sticky header, the brand.
    start(scope) {
      const sy = window.scrollY, vh = window.innerHeight;
      const shown = this.candidates().filter(({ r }) => r.bottom > sy && r.top < sy + vh);
      const hit = (scope && shown.find(({ el }) => scope.contains(el))) || shown[0];
      return hit ? hit.el : null;
    },

    nearest(from, dir) {
      const c = this.box(from);
      if (!c) return null;
      // Gap between two intervals, 0 when they overlap.
      const gap = (a1, a2, b1, b2) => Math.max(0, b1 - a2, a1 - b2);
      const vertical = dir === "up" || dir === "down";
      const fromPinned = this.pinned(from);
      let best = null, bestRank = Infinity, bestScore = Infinity;
      this.candidates().forEach(({ el, r }) => {
        if (el === from) return;
        let along, side;
        if (dir === "down")       { along = r.top - c.bottom;  side = gap(r.left, r.right, c.left, c.right); }
        else if (dir === "up")    { along = c.top - r.bottom;  side = gap(r.left, r.right, c.left, c.right); }
        else if (dir === "right") { along = r.left - c.right;  side = gap(r.top, r.bottom, c.top, c.bottom); }
        else                      { along = c.left - r.right;  side = gap(r.top, r.bottom, c.top, c.bottom); }
        if (along < -1) return; // not in that direction
        // Only within 45° of it: d at the end of a row stays put instead of
        // jumping to whatever lies far below.
        if (side > Math.max(along, 0)) return;
        // Sideways, the own row comes first: a link level with the cursor beats
        // one diagonally closer on the line below. Up and down walk the page:
        // the header and the scroll-top come last, so w enters the header only
        // at the top and s never parks on the scroll-top.
        let rank = !vertical && side > 0 ? 1 : 0;
        if (vertical && !fromPinned && this.pinned(el)) rank = 2;
        // Alignment weighs more than distance: a two-column layout walks its own column.
        const score = Math.max(along, 0) + side * 3;
        if (rank < bestRank || (rank === bestRank && score < bestScore)) {
          bestRank = rank; bestScore = score; best = el;
        }
      });
      return best;
    },

    arm() {
      document.documentElement.dataset.spatnav = "";
      if (!this.modeline) this.modeline = document.querySelector(".footer__mode");
      if (this.modeline) this.modeline.hidden = false;
      if (!this.cursor) {
        this.cursor = document.createElement("span");
        this.cursor.className = "spatnav-cursor";
        this.cursor.setAttribute("aria-hidden", "true");
        document.body.appendChild(this.cursor);
      }
      this.placeCursor();
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.exit(), this.config.idleMs);
    },

    exit() {
      if (!("spatnav" in document.documentElement.dataset)) return;
      delete document.documentElement.dataset.spatnav;
      if (this.modeline) this.modeline.hidden = true;
      if (this.cursor) this.cursor.hidden = true;
      clearTimeout(this.timer);
    },

    // The ▶ left of the focus ring, centred on it; where that would sit on
    // another stop (a row of links set edge to edge, like the nav) a ◀ on the
    // right, else a ▲ centred below. Pinned targets get viewport
    // coordinates (the glyph is fixed too), the rest document ones, so
    // scrolling needs no re-placing. Never past the viewport's width: a glyph
    // there would scroll the page sideways.
    placeCursor() {
      const c = this.cursor, el = document.activeElement;
      if (!c || !("spatnav" in document.documentElement.dataset)) return;
      if (!this.isCandidate(el)) {
        c.hidden = true;
        return;
      }
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const gap = (parseFloat(cs.outlineWidth) || 0) + (parseFloat(cs.outlineOffset) || 0) + 2;
      c.textContent = "▶";
      c.hidden = false;
      const g = c.getBoundingClientRect();
      const w = g.width, h = g.height, vw = document.documentElement.clientWidth;
      const spots = [
        ["▶", r.left - gap - w, r.top + r.height / 2 - h / 2],
        ["◀", r.right + gap, r.top + r.height / 2 - h / 2],
        ["▲", r.left + r.width / 2 - w / 2, r.bottom + gap],
      ];
      const [glyph, x0, y] = spots.find(([, x, y]) => x >= 0 && x + w <= vw &&
        !this.crowds({ left: x, right: x + w, top: y, bottom: y + h }, el)) || spots[2];
      const x = Math.max(0, Math.min(x0, vw - w));
      c.textContent = glyph;
      const pinned = this.pinned(el);
      c.classList.toggle("spatnav-cursor--pinned", pinned);
      c.style.setProperty("--spatnav-x", (pinned ? x : x + window.scrollX) + "px");
      c.style.setProperty("--spatnav-y", (pinned ? y : y + window.scrollY) + "px");
    },
  };

  // =============================================================================
  // Events Preview (homepage)
  // =============================================================================
  const EventsPreview = {
    init() {
      const el = document.getElementById("next-events-list");
      if (!el) return;

      loadEventsData()
        .then((data) => {
          var events = data.events;
          if (events && events.length) this.render(events, el, data.sources || null);
        })
        .catch(() => {});
    },

    render(events, el, sources) {
      const now = new Date();
      const DAYS = ["SO", "MO", "DI", "MI", "DO", "FR", "SA"];
      const pad = (n) => (n < 10 ? "0" + n : "" + n);
      const escHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

      // What happens at bitcircus101 — ours and the home sources, like the
      // events page's default view; the friends' calendars stay on /termine.
      // Without events-core.js (or pre-field data) nothing is a friend.
      const core = window.EventsCore;
      const rel = core && core.relationMap && core.sourceRelation && core.sourceBadge ? core : null;
      const relations = rel ? rel.relationMap(sources) : null;
      const isFriend = (e) => !!rel && rel.sourceRelation(relations, e.source) === "friend";

      // Not over yet: a running event stays until its end (events-core isOver);
      // without events-core, everything of today stays.
      const isOver = core && core.isOver
        ? (e) => core.isOver(e, now)
        : (e) => new Date(e.date + "T23:59:59") < now;
      const upcoming = events
        .filter((e) => !isFriend(e) && !isOver(e))
        .sort((a, b) => (a.date + (a.time || "")).localeCompare(b.date + (b.time || "")))
        .slice(0, 3);

      if (!upcoming.length) return;

      // Cancelled — rename, don't delete (events-core isCancelledTitle): the
      // row shows the title without the marker, struck through, and the
      // badge takes the time cell (auto column, never clipped like the title).
      // Without events-core.js the raw title stands, nothing breaks.
      let html = "";
      upcoming.forEach((e) => {
        const d = new Date(e.date + "T00:00:00");
        const dow = DAYS[d.getDay()];
        const date = pad(d.getDate()) + "." + pad(d.getMonth() + 1) + ".";
        const cancelled = !!(core && core.isCancelledTitle(e.title));
        const shown = cancelled ? core.stripCancelMarker(e.title) : e.title;
        const typeClass = (e.type ? " event-preview--" + e.type : "") +
          (cancelled ? " event-preview--cancelled" : "");
        // its own page when it has one (events-core hasPages, `page` on the
        // card), else the list
        const href = e.id && e.page ? "e/" + escHtml(e.id) + "/" : "events.html";
        html += '<a class="event-preview' + typeClass + '" href="' + href + '">';
        html += '<span class="event-preview__dow">' + dow + "</span>";
        html += '<span class="event-preview__date">' + date + "</span>";
        html +=
          '<span class="event-preview__title">' +
          escHtml(shown);
        // another calendar's event names its source (events-core sourceBadge)
        if (rel && rel.sourceBadge(relations, e.source)) {
          html += ' <span class="event-preview__source">' +
            escHtml(e.source) + "</span>";
        }
        html += "</span>";
        if (cancelled)
          html += '<span class="event-preview__cancelled"><span aria-hidden="true">✕ </span>abgesagt</span>';
        else {
          // "läuft" / "heute" / "morgen" (events-core whenWord), then the window
          const word = core && core.whenWord ? core.whenWord(e, now) : "";
          const span = e.time && e.endTime && e.endTime !== e.time ? e.time + "–" + e.endTime : e.time;
          if (word || span) {
            html += '<span class="event-preview__time">' +
              (word ? '<span class="event-preview__word' + (word === "läuft" ? " event-preview__word--now" : "") +
                '">' + word + "</span>" + (span ? " " : "") : "") +
              escHtml(span || "") + "</span>";
          }
        }
        html += "</a>";
      });

      el.innerHTML = html;
      el.removeAttribute("aria-busy");
    },
  };

  // =============================================================================
  // Footer: closed/open and the next event
  // =============================================================================
  // "OPEN" is a claim, so it only stands while an event at bitcircus101 runs
  // (events-core isRunning). Without data or events-core.js the footer keeps
  // its static link to the events page and claims nothing.
  const FooterNext = {
    init() {
      const state = document.querySelector(".footer__state");
      const link = document.querySelector(".footer__next-link");
      const core = window.EventsCore;
      if (!state || !link || !core) return;

      loadEventsData()
        .then((data) => {
          if (!Array.isArray(data.events)) return;
          const update = () => this.render(state, link, data, core);
          update();
          // A page left open must not go on claiming yesterday's state.
          setInterval(update, 60000);
        })
        .catch(() => {});
    },

    render(state, link, data, core) {
      const now = new Date();
      const relations = core.relationMap(data.sources);
      const events = data.events
        .filter((e) => core.sourceRelation(relations, e.source) !== "friend" &&
          !core.isCancelledTitle(e.title) && !core.isOver(e, now))
        .sort((a, b) => (a.date + (a.time || "")).localeCompare(b.date + (b.time || "")));
      const running = events.find((e) => core.isRunning(e, now));
      // Started, yet not running: its end is unknown, so "next" would be wrong.
      const started = (e) => e.time && new Date(e.date + "T" + e.time) <= now;
      const event = running || events.find((e) => !started(e));

      let text = "termine";
      let href = "events.html";
      if (event) {
        const d = new Date(event.date + "T00:00:00");
        const two = (n) => String(n).padStart(2, "0");
        const when = ["so", "mo", "di", "mi", "do", "fr", "sa"][d.getDay()] + " " +
          two(d.getDate()) + "." + two(d.getMonth() + 1) + "." + (event.time ? " " + event.time : "");
        text = (running ? "" : when + " · ") + event.title;
        if (event.id && event.page) href = "e/" + encodeURIComponent(event.id) + "/";
      }
      state.textContent = running ? "OPEN - now:" : "CLOSED - next event:";
      link.textContent = text;
      link.href = SITE_ROOT + href;
    },
  };

  // =============================================================================
  // Funding Status
  // =============================================================================
  const FundingStatus = {
    init() {
      // The percent arrives in the HTML: scripts/inject-layout.mjs stamps it
      // from funding.json at build time, so no page fetches that file. Without
      // the attribute the span keeps its static "lights: on" text.
      document.querySelectorAll(".footer__status").forEach(function (el) {
        var pct = parseInt(el.getAttribute("data-funding"), 10);
        if (!isNaN(pct)) FundingStatus.render(el, pct);
      });
    },

    render(el, pct) {
      var p = Math.max(0, Math.min(100, pct));
      var filled = Math.round(p / 10);
      var bar = "\u2588".repeat(filled) + "\u2591".repeat(10 - filled);

      var level = "red";
      if (p >= 80) level = "green";
      else if (p >= 33) level = "amber";

      el.classList.add("footer__status--" + level);

      // A disclosure button, not a span with a tabindex: Enter and Space work
      // for free, aria-expanded says what it does, and the visible text
      // "lights: 18%" is its name (the block glyphs are decoration).
      el.innerHTML =
        '<button type="button" class="footer__funding-bar" aria-expanded="false" aria-controls="footer-funding-info">lights: ' +
        '<span aria-hidden="true">' +
        bar +
        "</span> " +
        p +
        "%</button>" +
        '<div class="footer__funding-info" id="footer-funding-info">' +
        '<h3 class="footer__funding-info-head">[ LIGHTS ON? ]</h3>' +
        "<p>Miete, Strom, Internet &mdash; der Space kostet Geld.</p>" +
        "<p>" +
        bar +
        " " +
        p +
        "% der monatlichen Kosten sind gerade gedeckt.</p>" +
        "<p>\u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588\u2588 100% = Space l\u00e4uft aus eigener Kraft.</p>" +
        '<a href="support.html#dauerhaft">unterst\u00fctzen \u2192</a>' +
        "</div>";

      var btn = el.querySelector(".footer__funding-bar");
      var info = el.querySelector(".footer__funding-info");
      function setOpen(open) {
        info.classList.toggle("active", open);
        btn.setAttribute("aria-expanded", open ? "true" : "false");
      }

      // The button toggles; a click inside the popover is not a click
      // outside it; any other click on the page closes it.
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        setOpen(!info.classList.contains("active"));
      });
      info.addEventListener("click", function (e) {
        e.stopPropagation();
      });
      document.addEventListener("click", function () {
        setOpen(false);
      });

      // Keyboard: Escape closes and hands the focus back to the button (it
      // stops here — the same key would otherwise reach the mobile menu's
      // handler too); tabbing out of the popover in either direction closes
      // it, so no open panel is left behind off-screen.
      el.addEventListener("keydown", function (e) {
        if (e.key !== "Escape" || !info.classList.contains("active")) return;
        e.stopPropagation();
        setOpen(false);
        btn.focus();
      });
      el.addEventListener("focusout", function (e) {
        if (e.relatedTarget && !el.contains(e.relatedTarget)) setOpen(false);
      });
    },
  };

  // =============================================================================
  // Scroll to Top
  // =============================================================================
  const ScrollTop = {
    init() {
      var btn = document.createElement("button");
      btn.className = "scroll-top";
      btn.setAttribute("aria-label", "Nach oben scrollen");
      btn.innerHTML = "▲";
      btn.type = "button";
      document.body.appendChild(btn);

      // Show/hide on scroll
      // At the page end the footer bar scrolls in under the fixed button,
      // which then covered a corner of the funding status. Publish how far
      // the bar reaches into the viewport; the CSS lifts the button by that.
      var bar = document.querySelector(".footer__bar");
      function place() {
        btn.classList.toggle("visible", window.scrollY > 400);
        if (!bar) return;
        var overlap = Math.max(0, Math.ceil(window.innerHeight - bar.getBoundingClientRect().top));
        document.documentElement.style.setProperty("--footer-overlap", overlap + "px");
      }
      var ticking = false;
      function schedule() {
        if (!ticking) {
          requestAnimationFrame(function () {
            place();
            ticking = false;
          });
          ticking = true;
        }
      }
      window.addEventListener("scroll", schedule, { passive: true });
      window.addEventListener("resize", schedule, { passive: true });
      // A re-render (/events: filter toggle, 30 s refresh) moves the footer
      // without a scroll event.
      if ("ResizeObserver" in window) new ResizeObserver(schedule).observe(document.body);
      // A reload restores the scroll position without a scroll event.
      place();

      btn.addEventListener("click", function () {
        window.scrollTo({
          top: 0,
          behavior: prefersReducedMotion() ? "auto" : "smooth",
        });
        // The button is about to fade out under the focus: hand it to the
        // content instead of leaving it on a tab stop that stops existing.
        focusTarget(document.getElementById("main-content"), true);
      });
    },
  };

  // =============================================================================
  // Logo slider (Freund*innen) — load partner logos when section nears viewport
  // =============================================================================
  const LogoSliderLazy = {
    init() {
      const root = document.getElementById("freundinnen");
      if (!root) return;
      const imgs = root.querySelectorAll("img.logo-slider__img[data-src]");
      if (!imgs.length) return;

      const hydrate = () => {
        imgs.forEach((img) => {
          const ds = img.getAttribute("data-src");
          if (ds) {
            img.src = ds;
            img.removeAttribute("data-src");
          }
        });
      };

      if (typeof IntersectionObserver === "undefined") {
        hydrate();
        return;
      }

      const io = new IntersectionObserver(
        (entries) => {
          for (let i = 0; i < entries.length; i++) {
            if (entries[i].isIntersecting) {
              io.disconnect();
              hydrate();
              return;
            }
          }
        },
        { root: null, rootMargin: "160px 0px 240px 0px", threshold: 0 }
      );
      io.observe(root);
    },
  };

  // =============================================================================
  // Footer Year
  // =============================================================================
  const FooterYear = {
    init() {
      const year = new Date().getFullYear();
      document.querySelectorAll(".footer__year").forEach((el) => {
        el.textContent = year;
      });
    },
  };

  // =============================================================================
  // Theme toggle (dark / light) — reverse video for the whole page
  // =============================================================================
  const Theme = {
    init() {
      const btn = document.getElementById("theme-toggle");
      if (!btn) return;
      const isLight = () => document.documentElement.dataset.theme === "light";
      btn.setAttribute("aria-pressed", String(isLight()));
      utils.addEventListenerSafe(btn, "click", () => {
        const nowLight = !isLight();
        document.documentElement.dataset.theme = nowLight ? "light" : "";
        BC.storage.set(BC.storage.KEYS.THEME, nowLight ? "light" : "dark");
        btn.setAttribute("aria-pressed", String(nowLight));
      });
    },
  };

  // =============================================================================
  // Copy buttons (/calendar/: "⧉" next to each feed address)
  // =============================================================================
  // The markup ships them hidden, so without JavaScript or without the Clipboard
  // API (plain http) there is no dead control — the address stays selectable.
  const CopyButtons = {
    init() {
      if (!navigator.clipboard || !navigator.clipboard.writeText) return;
      // The aria-label hides the button's "✓", so the outcome is also spoken
      // through the page's polite live region (#copy-status, sr-only).
      const status = document.getElementById("copy-status");
      const say = (msg) => { if (status) status.textContent = msg; };
      document.querySelectorAll("button[data-copy]").forEach((btn) => {
        // Read once: a second click while "✓" shows must not take it for the label.
        const label = btn.textContent;
        let timer = 0;
        const show = (mark, msg) => {
          btn.textContent = mark;
          say(msg);
          clearTimeout(timer);
          timer = setTimeout(() => { btn.textContent = label; say(""); }, 1200);
        };
        btn.hidden = false;
        utils.addEventListenerSafe(btn, "click", () => {
          navigator.clipboard.writeText(btn.dataset.copy).then(
            () => show("✓", "Adresse kopiert"),
            () => show("✕", "Kopieren nicht möglich – die Adresse lässt sich markieren"),
          );
        });
      });
    },
  };

  // =============================================================================
  // Main Application
  // =============================================================================
  const App = {
    init() {
      Navigation.init();
      Carousel.init();
      MapHandler.init();
      Accessibility.init();
      SpatialNav.init();
      EventsPreview.init();
      FooterNext.init();
      FundingStatus.init();
      ScrollTop.init();
      FooterYear.init();
      LogoSliderLazy.init();
      Theme.init();
      CopyButtons.init();
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => App.init());
  } else {
    App.init();
  }
})();
