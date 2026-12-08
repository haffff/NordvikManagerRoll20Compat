// See attrBinding.js's header for the loading model (plain <script>,
// window.Roll20Compat namespace, no bundler).
//
// pictosFallback.js: Roll20 ships a "Pictos" icon font that draws icons for
// plain ASCII characters, and sheets use it everywhere (529 sheets in the
// corpus): <span class="pictos">y</span> is a gear, "3" a check mark. Pictos
// is commercial (pictos.cc), so it isn't bundled, and without it those
// elements showed the raw letters. This swaps known glyphs for Unicode
// symbols in any element set in Pictos, including rows added later.
//
// The meanings come from the sheets' own comments ("3 in Pictos is a check
// mark", "& in Pictos is a + sign, while + is a plus inside a circle",
// "x in Pictos is a crossed hammer and wrench", "y = Pictos font Gear icon")
// and from how sheets use them (i on info popups, p on edit-mode toggles,
// _ as the open state where & is the closed one). Anything else is left as
// authored rather than guessed.
//
// Glyphs drawn with CSS content (WFRP 4e's repeating-section buttons:
// `.repcontrol_add:before { content: "&"; font-family: Pictos }`) are found
// through the sheet's rules: elements matching a ::before/::after rule whose
// content is a known glyph, and whose pseudo-element is set in Pictos, get
// the symbol through an attribute and one injected rule.
//
// The sheet's CSS arrives as <link> stylesheets that load after the runtime
// may have started, so everything is scanned again as each one loads (before
// that, nothing is in Pictos yet).
(function (global) {
  "use strict";
  const Roll20Compat = (global.Roll20Compat = global.Roll20Compat || {});

  // ── Pure logic (Node-testable — no DOM) ───────────────────────────────────
  const GLYPHS = {
    "3": "✓",
    "&": "+",
    "+": "⊕",
    x: "⚒",
    y: "⚙",
    i: "ℹ",
    p: "✎",
    _: "−",
  };
  const MAX_GLYPHS = 3;

  /** Whether a computed font-family asks for Pictos first (not pictos-three/-custom, other fonts). */
  function isPictosFont(fontFamily) {
    const first = String(fontFamily ?? "").split(",")[0].trim().replace(/^["']|["']$/g, "");
    return first.toLowerCase() === "pictos";
  }

  /** The Unicode symbols for a short run of known Pictos glyphs, or null to leave the text alone. */
  function mapText(text) {
    const glyphs = Array.from(String(text ?? "").trim());
    if (glyphs.length === 0 || glyphs.length > MAX_GLYPHS) return null;
    if (!glyphs.every((g) => Object.prototype.hasOwnProperty.call(GLYPHS, g))) return null;
    return glyphs.map((g) => GLYPHS[g]).join("");
  }

  /** A computed or declared `content` value ('"&"') as its symbols, or null. */
  function mapContent(content) {
    const m = /^\s*(["'])([^"']{1,3})\1\s*$/.exec(String(content ?? ""));
    return m ? mapText(m[2]) : null;
  }

  /**
   * The parts of a selector list that end in ::before / ::after, as
   * { base, pseudo } ("a.x:before, b" → [{ base: "a.x", pseudo: "before" }]).
   * Lists inside :is()/:not() aren't split; a part that can't be read is
   * skipped by the caller (querySelectorAll throws).
   */
  function pseudoTargets(selectorText) {
    const targets = [];
    let depth = 0;
    let start = 0;
    const text = String(selectorText ?? "");
    const parts = [];
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === "(") depth++;
      else if (c === ")") depth--;
      else if (c === "," && depth === 0) {
        parts.push(text.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(text.slice(start));
    for (const part of parts) {
      const m = /^(.*?)::?(before|after)\s*$/i.exec(part.trim());
      if (m) targets.push({ base: m[1].trim() || "*", pseudo: m[2].toLowerCase() });
    }
    return targets;
  }

  Roll20Compat.PictosLogic = { isPictosFont, mapText, mapContent, pseudoTargets };

  // ── DOM ───────────────────────────────────────────────────────────────────
  const DONE_ATTR = "data-r20c-pictos";
  // Fonts that carry these symbols on Windows, Linux and macOS.
  const SYMBOL_FONTS = '"Segoe UI Symbol", "Noto Sans Symbols 2", "Apple Symbols", system-ui, sans-serif';

  function replaceGlyphs(el) {
    if (el.hasAttribute(DONE_ATTR) || el.children.length > 0) return;
    // A bound field's text is the sheet's data, rewritten on every change.
    if ((el.getAttribute("name") || "").startsWith("attr_")) return;
    const mapped = mapText(el.textContent);
    if (mapped === null) return;
    if (!isPictosFont(global.getComputedStyle(el).fontFamily)) return;
    el.setAttribute(DONE_ATTR, el.textContent);
    el.textContent = mapped;
    el.style.fontFamily = SYMBOL_FONTS;
  }

  // ── ::before / ::after content ──
  const PSEUDO_ATTR = { before: "data-r20c-pictos-before", after: "data-r20c-pictos-after" };
  const PSEUDO_STYLE_ID = "r20c-pictos-pseudo";
  let pseudoTargetList = [];

  // Every style rule of the document's stylesheets, inside @media/@supports too.
  // A stylesheet whose rules can't be read (another origin) is skipped.
  function styleRules(doc) {
    const rules = [];
    const walk = (list) => {
      for (const rule of list) {
        if (rule.selectorText !== undefined && rule.style) rules.push(rule);
        else if (rule.cssRules) walk(rule.cssRules);
      }
    };
    for (const sheet of doc.styleSheets) {
      try {
        walk(sheet.cssRules);
      } catch (e) {
        /* unreadable: skip */
      }
    }
    return rules;
  }

  // The ::before/::after selectors whose content is a known glyph (the font
  // may come from another rule: checked per element on the computed style).
  function collectPseudoTargets(doc) {
    const seen = new Set();
    const list = [];
    for (const rule of styleRules(doc)) {
      if (mapContent(rule.style.content) === null) continue;
      for (const t of pseudoTargets(rule.selectorText)) {
        const id = t.pseudo + " " + t.base;
        if (seen.has(id)) continue;
        seen.add(id);
        list.push(t);
      }
    }
    return list;
  }

  function ensurePseudoStyle(doc) {
    if (doc.getElementById(PSEUDO_STYLE_ID)) return;
    const style = doc.createElement("style");
    style.id = PSEUDO_STYLE_ID;
    style.textContent = ["before", "after"]
      .map((p) => `[${PSEUDO_ATTR[p]}]::${p} { content: attr(${PSEUDO_ATTR[p]}) !important; font-family: ${SYMBOL_FONTS} !important; }`)
      .join("\n");
    (doc.head || doc.documentElement).appendChild(style);
  }

  function replacePseudo(el, pseudo) {
    const attr = PSEUDO_ATTR[pseudo];
    if (el.hasAttribute(attr)) return;
    const style = global.getComputedStyle(el, "::" + pseudo);
    if (!isPictosFont(style.fontFamily)) return;
    const mapped = mapContent(style.content);
    if (mapped === null) return;
    ensurePseudoStyle(el.ownerDocument);
    el.setAttribute(attr, mapped);
  }

  function scanPseudo(node) {
    for (const { base, pseudo } of pseudoTargetList) {
      let matches;
      try {
        matches = node.matches(base) ? [node, ...node.querySelectorAll(base)] : node.querySelectorAll(base);
      } catch (e) {
        continue; // a selector the browser can't take apart this way
      }
      for (const el of matches) replacePseudo(el, pseudo);
    }
  }

  function scan(node) {
    if (node.nodeType === 3) node = node.parentElement;
    if (!node || node.nodeType !== 1) return;
    replaceGlyphs(node);
    for (const el of node.querySelectorAll("*")) replaceGlyphs(el);
    scanPseudo(node);
  }

  /**
   * Replaces Pictos glyphs under root now, again as each stylesheet loads, and
   * in anything added later (repeating rows).
   */
  function install(root) {
    const doc = root.ownerDocument || global.document;
    const refresh = () => {
      pseudoTargetList = collectPseudoTargets(doc);
      scan(root);
    };
    refresh();

    // The sheet's own CSS (data: <link>s) may not have loaded yet.
    const links = [...doc.querySelectorAll('link[rel~="stylesheet"]')];
    for (const link of links) link.addEventListener("load", refresh, { once: true });
    global.addEventListener?.("load", refresh, { once: true });

    if (typeof global.MutationObserver !== "function") {
      return () => {
        for (const link of links) link.removeEventListener("load", refresh);
        global.removeEventListener?.("load", refresh);
      };
    }
    const observer = new global.MutationObserver((mutations) => {
      for (const m of mutations) for (const node of m.addedNodes) scan(node);
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      for (const link of links) link.removeEventListener("load", refresh);
      global.removeEventListener?.("load", refresh);
    };
  }

  Roll20Compat.PictosFallback = { install };
})(typeof window !== "undefined" ? window : globalThis);
