#!/usr/bin/env node
// Plain-Node smoke tests for the pure logic modules in roll20compat-shared
// (translateFormula, rollQuery, rollTemplateParser) — no test framework, no
// build step, so this can run against source directly (`pnpm run smoke`).
// Grounded in real formulas/templates pulled from the actual Roll20 sheets
// this addon ports (Blades in the Dark, Fate Core, Dungeon World).
//
// Does NOT cover the three .jsx components or the two hooks — no test
// runner exists in this repo yet, and standing one up wasn't in scope for
// the shared-library deliverable. That's the gap to close before shipping
// a real card built on top of this library.
import { createRequire } from "node:module";
import vm from "node:vm";
import * as RollTemplateEngine from "../card_sources/roll20compat-shared/tools/rollTemplateEngine.mjs";
import { translateFormula, Roll20FormulaError } from "../card_sources/roll20compat-shared/dice/roll20FormulaTranslator.js";
import { hasQueries, parseQueries, resolveQueries } from "../card_sources/roll20compat-shared/components/rollQuery.js";
import { renderRollTemplateHtml } from "../card_sources/roll20compat-shared/components/rollTemplateParser.js";
import { splitWorkerScript, wrapCharsheet, stripRollTemplates, stripLocalLinks, expandSelfClosingTags, scopeSheetCss, extractRollTemplates, extractRollTemplateCss, prefixSheetClasses } from "../card_sources/roll20compat-shared/tools/sheetTransform.mjs";

// runtime/*.js are plain CommonJS scripts (no ES module export — they're
// loaded as <script> tags directly inside a card's sandboxed iframe, see
// attrBinding.js's header), so they're pulled in via require() for their
// side effect of attaching to globalThis.Roll20Compat, same as they would
// attach to window.Roll20Compat in a browser.
const require = createRequire(import.meta.url);
require("../card_sources/roll20compat-shared/runtime/propertyStore.js");
require("../card_sources/roll20compat-shared/runtime/attrBinding.js");
require("../card_sources/roll20compat-shared/runtime/repeatingBinding.js");
require("../card_sources/roll20compat-shared/runtime/translationFill.js");
require("../card_sources/roll20compat-shared/runtime/sheetWorkerShim.js");
require("../card_sources/roll20compat-shared/runtime/rollDispatch.js");
require("../card_sources/roll20compat-shared/runtime/rollButtons.js");
require("../card_sources/roll20compat-shared/runtime/pictosFallback.js");
// bootstrap.js has no pure logic to test (it's the DOM/CardAPI orchestration
// entry point — see its own header) — required here only to catch syntax
// errors early. It no-ops safely in Node (no window.CardAPI, no DOM).
require("../card_sources/roll20compat-shared/runtime/bootstrap.js");
const { AttrLogic } = globalThis.Roll20Compat;
const { RepeatingLogic } = globalThis.Roll20Compat;
const { SheetWorkerLogic } = globalThis.Roll20Compat;
const { RollDispatchLogic, FormulaTranslation } = globalThis.Roll20Compat;
const { RollButtonsLogic } = globalThis.Roll20Compat;
const { PictosLogic } = globalThis.Roll20Compat;

let failures = 0;
const check = (label, actual, expected) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures++;
    console.error(`FAIL ${label}\n  got:      ${a}\n  expected: ${e}`);
  } else {
    console.log(`ok   ${label}`);
  }
};

const expectThrows = (label, fn, ErrorType) => {
  try {
    const result = fn();
    failures++;
    console.error(`FAIL ${label}\n  expected throw, got: ${JSON.stringify(result)}`);
  } catch (e) {
    check(label, e instanceof ErrorType, true);
  }
};

// ── roll20FormulaTranslator ────────────────────────────────────────────────

// Fate Core's real formula: /me rolls [[4dF+8+@{RollModifiers}]] @{Leg1}
check(
  "Fate Core formula translates cleanly",
  translateFormula("[[4dF+8+@{RollModifiers}]]", { RollModifiers: "2" }),
  "4dF+8+2"
);

check("plain NdM+arith with comment stripped", translateFormula("1d20+5 [Attack Roll]", {}), "1d20+5");
check("kh/cs modifiers pass through untouched", translateFormula("4d6kh3", {}), "4d6kh3");

expectThrows(
  "missing attribute throws Roll20FormulaError",
  () => translateFormula("1d20+@{missingAttr}", {}),
  Roll20FormulaError
);

// Blades' real grouped-pool formula must be rejected, not silently mangled
expectThrows(
  "Blades pool formula rejected as unsupported",
  () =>
    translateFormula(
      "[[{[[[[{@{hunt}+2+d0}<0]]*2]]d6skl1cf<3, [[(@{hunt}+2)d1>1]]d6skh1cf<3}kh1]]",
      { hunt: "2" }
    ),
  Roll20FormulaError
);

expectThrows("unresolved ?{} query throws", () => translateFormula("?{Extra|0}d6", {}), Roll20FormulaError);

// A nested inline roll is rolled first in Roll20 and its total added in —
// flattened into a parenthesised part of the outer formula, and never eaten
// by comment-stripping (the inner "[2d6]" of "1d20+[[2d6]]" looks like a
// Roll20 comment to COMMENT_RE). Cyberpunk 2020's skill rolls are
// [[1d10!! + [[@{Ref}]] ]].
check(
  "nested inline rolls are flattened into the outer formula, comments inside them included",
  ["1d20+[[2d6]]", "1d10!! + [[@{Ref}]] ", "1d6 + [[ [[1]] + 2 [bonus] ]]"].map((f) => translateFormula(f, { Ref: 7 })),
  ["1d20+(2d6)", "1d10!! + (7)", "1d6 + ((1) + 2 )"]
);

// ── rollQuery ───────────────────────────────────────────────────────────────

check("hasQueries true", hasQueries("?{Extra|0}d6"), true);
check("hasQueries false", hasQueries("4d6kh3"), false);

const blades = parseQueries("&{template:bitd} {{position=?{Position|Risky|Controlled|Desperate}}} {{extra=?{Extra|0}}}");
check("Blades: two distinct queries found", blades.length, 2);
check("Blades: dropdown query shape", blades[0], {
  raw: "?{Position|Risky|Controlled|Desperate}",
  prompt: "Position",
  kind: "select",
  options: [
    { label: "Risky", value: "Risky" },
    { label: "Controlled", value: "Controlled" },
    { label: "Desperate", value: "Desperate" },
  ],
});
check("Blades: default-value query shape", blades[1], {
  raw: "?{Extra|0}",
  prompt: "Extra",
  kind: "input",
  default: "0",
});

check(
  "resolveQueries substitutes both",
  resolveQueries("pos=?{Position|Risky|Controlled} extra=?{Extra|0}", {
    "?{Position|Risky|Controlled}": "Controlled",
    "?{Extra|0}": "2",
  }),
  "pos=Controlled extra=2"
);

// ── rollTemplateParser (Dungeon World-shaped move template, simplified) ─────

const tpl = `<div class="rt-header">{{movename}}</div>
{{#trigger}}<div class="rt-row">Trigger: {{trigger}}</div>{{/trigger}}
{{#details}}<div class="rt-row">Details: {{details}}</div>{{/details}}`;

check(
  "truthy block renders, falsy block omitted",
  renderRollTemplateHtml(tpl, { movename: "Hack & Slash", trigger: "You attack" }),
  `<div class="rt-header">Hack &amp; Slash</div>\n<div class="rt-row">Trigger: You attack</div>\n`
);

check(
  "field values are HTML-escaped",
  renderRollTemplateHtml("{{name}}", { name: "<script>alert(1)</script>" }),
  "&lt;script&gt;alert(1)&lt;/script&gt;"
);

// ── attrBinding pure logic (real autocalc formulas from the corpus) ─────────

// 13th Age Glorantha's real INI-mod autocalc field:
// <input type="number" name="attr_INI-mod" value="@{level}+@{INI-mod-selected}+@{INI-bonus}-@{INI-penalty}" disabled>
check(
  "parseAutocalcRefs finds all four @{} refs, de-duplicated",
  AttrLogic.parseAutocalcRefs("@{level}+@{INI-mod-selected}+@{INI-bonus}-@{INI-penalty}"),
  ["level", "INI-mod-selected", "INI-bonus", "INI-penalty"]
);

check(
  "evaluateAutocalc computes the real INI-mod formula",
  AttrLogic.evaluateAutocalc("@{level}+@{INI-mod-selected}+@{INI-bonus}-@{INI-penalty}", {
    level: "3",
    "INI-mod-selected": "2",
    "INI-bonus": "1",
    "INI-penalty": "0",
  }),
  6
);

check(
  "evaluateAutocalc coerces a missing/non-numeric attr to 0 rather than throwing",
  AttrLogic.evaluateAutocalc("@{level}+@{missing}", { level: "3" }),
  3
);

check(
  "evaluateAutocalc refuses anything that isn't pure arithmetic after substitution",
  AttrLogic.evaluateAutocalc("@{level}; console.log(1)", { level: "3" }),
  null
);

check(
  "classifyInput: disabled input with an @{} formula value is autocalc",
  AttrLogic.classifyInput({ tagName: "INPUT", type: "number", value: "@{level}/2", disabled: true }),
  "autocalc"
);

check(
  "classifyInput: checkbox is checkbox even with a formula value (13th Age's init_tiebreaker case)",
  AttrLogic.classifyInput({ tagName: "INPUT", type: "checkbox", value: "@{dexterity}/100", disabled: false }),
  "checkbox"
);

check(
  "classifyInput: plain enabled text input is a normal value binding",
  AttrLogic.classifyInput({ tagName: "INPUT", type: "text", value: "10", disabled: false }),
  "value"
);

check(
  "classifyInput: a non-form attr_ element (e.g. <span name='attr_x'>) is display-only",
  AttrLogic.classifyInput({ tagName: "SPAN", value: "10" }),
  "display"
);

// ── repeatingBinding pure logic ──────────────────────────────────────────────

check(
  "parseRepeatingSectionName extracts the section name from a real class list",
  RepeatingLogic.parseRepeatingSectionName("sheet-inventory-row repeating_items sheet-flexrow"),
  "items"
);

check("parseRepeatingSectionName returns null for a non-repeating fieldset", RepeatingLogic.parseRepeatingSectionName("sheet-tab-content"), null);

check(
  "groupBySectionName groups two fieldsets sharing the same repeating_X class (corpus-confirmed pattern)",
  Object.keys(
    RepeatingLogic.groupBySectionName([
      { className: "repeating_motivations sheet-compact" },
      { className: "repeating_motivations sheet-detail" },
      { className: "repeating_wealth" },
    ])
  ).sort(),
  ["motivations", "wealth"]
);

// ── sheetWorkerShim pure logic ───────────────────────────────────────────────

check(
  "parseRepeatingKey splits a repeating field key using known section names, not guessing",
  SheetWorkerLogic.parseRepeatingKey("repeating_weapons_-K1a2b3c_name", ["weapons", "armor"]),
  { section: "weapons", rowId: "-K1a2b3c", field: "name" }
);

check(
  "parseRepeatingKey prefers the longest matching section name over a shorter prefix",
  SheetWorkerLogic.parseRepeatingKey("repeating_hp_tracker_-abc_max", ["hp", "hp_tracker"]),
  { section: "hp_tracker", rowId: "-abc", field: "max" }
);

check(
  "parseRepeatingKey returns null for a plain (non-repeating) attr name",
  SheetWorkerLogic.parseRepeatingKey("strength", ["weapons"]),
  null
);

check(
  "parseRepeatingKey returns null when the section isn't known on this sheet",
  SheetWorkerLogic.parseRepeatingKey("repeating_ghost_-abc_name", ["weapons"]),
  null
);

check(
  "parseEventSpec: plain attr change",
  SheetWorkerLogic.parseEventSpec("change:hp"),
  [{ type: "change", attr: "hp", raw: "change:hp" }]
);

check(
  "parseEventSpec: repeating attr change (real corpus shape, 94.7% of on() calls use one of these 5 forms)",
  SheetWorkerLogic.parseEventSpec("change:repeating_weapons:name"),
  [{ type: "change", section: "weapons", attr: "name", raw: "change:repeating_weapons:name" }]
);

check(
  "parseEventSpec: repeating section change (any field)",
  SheetWorkerLogic.parseEventSpec("change:repeating_weapons"),
  [{ type: "change", section: "weapons", attr: null, raw: "change:repeating_weapons" }]
);

check(
  "parseEventSpec: clicked / sheet:opened / remove, plus space-separated multi-spec",
  SheetWorkerLogic.parseEventSpec("clicked:roll_attack sheet:opened remove:repeating_weapons"),
  [
    { type: "clicked", action: "roll_attack", raw: "clicked:roll_attack" },
    { type: "sheet:opened", raw: "sheet:opened" },
    { type: "remove", section: "weapons", raw: "remove:repeating_weapons" },
  ]
);

check(
  "generateRowID output always satisfies the server's accepted id charset/length (^[A-Za-z0-9_-]{1,64}$)",
  Array.from({ length: 20 }, () => SheetWorkerLogic.ROWID_RE.test(SheetWorkerLogic.generateRowID())).every(Boolean),
  true
);

// ── rollDispatch pure logic ──────────────────────────────────────────────────

check(
  "FormulaTranslation.translateFormula (vanilla duplicate) matches the ES-module version's behavior",
  FormulaTranslation.translateFormula("[[4dF+8+@{RollModifiers}]]", { RollModifiers: "2" }),
  "4dF+8+2"
);

// Real queries from the bundled sheets: Blades' Label,Value dropdown, a
// plain default, a no-default free-text query, and D&D5E Scrolls' dropdown
// with a deliberately empty option value.
const realQueryFormula =
  "?{Position|Risky,position=Risky|Desperate,position=Desperate|Fortune roll,short=short} " +
  "1d20+?{Modifier|0} ?{Notes} ?{Proficient?|No, |Yes,+2} ?{Modifier|0}";
check(
  "RollButtonsLogic.parseQueries (vanilla duplicate) matches rollQuery.js's parseQueries on real sheet queries",
  RollButtonsLogic.parseQueries(realQueryFormula),
  parseQueries(realQueryFormula)
);
check(
  "RollButtonsLogic.resolveQueries (vanilla duplicate) matches rollQuery.js's resolveQueries, including a repeated query answered once",
  RollButtonsLogic.resolveQueries(realQueryFormula, { "?{Modifier|0}": "3", "?{Proficient?|No, |Yes,+2}": "" }),
  resolveQueries(realQueryFormula, { "?{Modifier|0}": "3", "?{Proficient?|No, |Yes,+2}": "" })
);

check(
  "buildRollCommand's template argument is a single space-free token (ChatHandler.ParseCommand does message.Split(\" \") with no quoting — a space inside the template JSON would silently shift splitted[2])",
  RollDispatchLogic.buildRollCommand("1d20+5", "r20n1a2b3c").split(" ").length,
  3
);

check(
  "buildRollCommand shape (nonce rides in borderColor, not a visibly-rendered field)",
  RollDispatchLogic.buildRollCommand("1d20+5", "abc123"),
  '/roll 1d20+5 {"borderColor":"abc123"}'
);

check(
  "buildRollCommand strips whitespace from the translated formula — real sheets write \"1d20 + 5\" with " +
    "spaces around operators, and a stray space would silently shift ChatHandler.ParseCommand's " +
    "splitted[2] (its Split(\" \") has no quoting), dropping the correlation nonce",
  RollDispatchLogic.buildRollCommand("1d20 + 5", "abc123"),
  '/roll 1d20+5 {"borderColor":"abc123"}'
);

check(
  "parseRollBroadcast extracts a real RollChatTemplate-shaped broadcast",
  RollDispatchLogic.parseRollBroadcast(
    JSON.stringify({ borderColor: "abc123", message: "Roll", roll: { result: 15, rolled: "1d20+5", dices: [] } })
  ),
  { borderColor: "abc123", message: "Roll", roll: { result: 15, rolled: "1d20+5", dices: [] } }
);

check(
  "parseRollBroadcast returns null for plain chat text (not a roll result)",
  RollDispatchLogic.parseRollBroadcast("just chatting, not a roll"),
  null
);

// ── rollButtons pure logic ───────────────────────────────────────────────────

check(
  "extractRollFormula pulls the dice formula out of a full roll-template button value",
  RollButtonsLogic.extractRollFormula("&{template:default} {{roll=[[1d20+@{mod}]]}} {{label=Attack}}"),
  "1d20+@{mod}"
);

check(
  "extractRollFormula falls back to the bare value when there's no [[...]] wrapper",
  RollButtonsLogic.extractRollFormula("1d20+@{mod}"),
  "1d20+@{mod}"
);

check(
  "extractRollFormula strips a literal /roll prefix some sheets author directly",
  RollButtonsLogic.extractRollFormula("/roll 1d20+@{mod}"),
  "1d20+@{mod}"
);

check(
  "actionNameFromButtonName strips Roll20's act_ prefix convention",
  RollButtonsLogic.actionNameFromButtonName("act_attack"),
  "attack"
);

check(
  "actionNameFromButtonName passes through a name with no act_ prefix (corpus has a minority of these)",
  RollButtonsLogic.actionNameFromButtonName("attack"),
  "attack"
);

// ── sheetTransform.mjs pure logic ──────────────────────────────────────────────

check(
  "splitWorkerScript extracts a worker block and removes it from the main HTML",
  splitWorkerScript(
    '<html><body><input name="attr_hp"></body>\n' +
      '<script type="text/worker">\n  on("sheet:opened", function(){});\n</script>\n</html>'
  ),
  {
    mainHtml: '<html><body><input name="attr_hp"></body>\n\n</html>',
    workerJs: 'on("sheet:opened", function(){});',
  }
);

check(
  "splitWorkerScript returns workerJs: null for a pure HTML/CSS sheet (Numenera's case — no worker script tag at all; " +
    "Blades in the Dark was wrongly assumed worker-less earlier and actually has one, confirmed against the real corpus checkout)",
  splitWorkerScript('<html><body><input name="attr_hp"></body></html>'),
  { mainHtml: "<html><body><input name=\"attr_hp\"></body></html>", workerJs: null }
);

check(
  "splitWorkerScript concatenates more than one worker block, in document order",
  splitWorkerScript(
    '<script type="text/worker">on("a", f);</script><div></div><script type=\'text/worker\'>on("b", g);</script>'
  ).workerJs,
  'on("a", f);\n\non("b", g);'
);

// Runs a worker script the way the runtime does (one classic script, Roll20
// host API as globals) and returns the on() specs it registered plus any
// console.error messages — so the multi-block checks below prove the output
// actually RUNS, not just that it's a different string.
function runWorker(workerJs) {
  const specs = [];
  const errors = [];
  const context = vm.createContext({
    on: (spec) => specs.push(spec),
    setAttrs: () => {},
    console: { error: (msg) => errors.push(String(msg)) },
  });
  vm.runInContext(workerJs, context);
  return { specs, errors };
}

// 13th Age Glorantha's real shape: every block redeclares the same top-level
// const. Plain-joined, that's a SyntaxError that killed ALL four blocks.
const duplicateConstSheet = [
  'const buttonlist = ["standard","magic"]; buttonlist.forEach(b => on(`clicked:${b}`, () => setAttrs({ sheetAbil: b })));',
  'const buttonlist = ["specials-off","specials-on"]; buttonlist.forEach(b => on(`clicked:${b}`, () => setAttrs({ sheetSpecial: b })));',
]
  .map((js) => `<script type="text/worker">${js}</script>`)
  .join("<div></div>");
check(
  "splitWorkerScript isolates blocks that redeclare the same top-level const (13th Age Glorantha), so every block's handlers still register",
  runWorker(splitWorkerScript(duplicateConstSheet).workerJs),
  { specs: ["clicked:standard", "clicked:magic", "clicked:specials-off", "clicked:specials-on"], errors: [] }
);

// Dragon Ball Universe / Paradigm's RWBY shape: one block is itself broken.
const brokenBlockSheet =
  '<script type="text/worker">on("change:a", () => {</script>' +
  '<script type="text/worker">on("change:b", () => {});</script>';
const brokenBlockResult = runWorker(splitWorkerScript(brokenBlockSheet).workerJs);
check(
  "splitWorkerScript skips a syntactically broken block with a visible console.error, and the other blocks still run",
  {
    specs: brokenBlockResult.specs,
    errorMentionsBlock: brokenBlockResult.errors.length === 1 && brokenBlockResult.errors[0].includes("block 1 of 2"),
  },
  { specs: ["change:b"], errorMentionsBlock: true }
);

check(
  "stripRollTemplates removes a real <rolltemplate> block (13th Age Glorantha's own markup) that would otherwise render its {{...}} placeholder syntax as literal visible text",
  stripRollTemplates(
    '<div class="sheet-core">content</div>' +
      '<rolltemplate class="sheet-rolltemplate-13G_red">' +
      "<table><tr><td>{{name}}</td></tr>" +
      "{{#allprops() character_name character_id name_link usage type text}}" +
      "<tr><td>{{key}}</td><td>{{value}}</td></tr>" +
      "{{/allprops() character_name character_id name_link usage type text}}" +
      "</table></rolltemplate>"
  ),
  '<div class="sheet-core">content</div>'
);

check(
  "stripRollTemplates removes multiple blocks (13th Age Glorantha has 9, one per named color)",
  stripRollTemplates(
    '<rolltemplate class="a"><tr>{{name}}</tr></rolltemplate>' +
      "<div>keep-me</div>" +
      '<rolltemplate class="b"><tr>{{name}}</tr></rolltemplate>'
  ),
  "<div>keep-me</div>"
);

check(
  "expandSelfClosingTags closes self-closed non-void elements (Imperium Maledictum's <span name=\"attr_str\" />, which otherwise swallowed its whole characteristics grid)",
  expandSelfClosingTags('<td><span name="attr_str" /></td><td><button type="roll" name="roll_str" value="[[1d100]]"/></td><textarea name="attr_notes"/>'),
  '<td><span name="attr_str"></span></td><td><button type="roll" name="roll_str" value="[[1d100]]"></button></td><textarea name="attr_notes"></textarea>'
);

check(
  "expandSelfClosingTags leaves void elements alone, and is quote-aware for \">\" and \"/>\" inside attribute values (roll formulas)",
  expandSelfClosingTags(
    `<input type="text" name="attr_a" /><br/><button type="roll" value="[[1d20>15]] {{x=a/>b}}" /><button type='roll' value='&{template:t} {{r=[[2d6>4]]}}'/>`
  ),
  `<input type="text" name="attr_a" /><br/><button type="roll" value="[[1d20>15]] {{x=a/>b}}"></button><button type='roll' value='&{template:t} {{r=[[2d6>4]]}}'></button>`
);

check(
  "expandSelfClosingTags keeps a self-closed tag the author closes later as an opener (Classic Traveller's <select ... /> + <option>s + </select>, a working dropdown on Roll20)",
  expandSelfClosingTags('<td><select name="attr_service" /><option value="Navy">Navy</option><option value="Army">Army</option></select></td>'),
  '<td><select name="attr_service" /><option value="Navy">Navy</option><option value="Army">Army</option></select></td>'
);

check(
  "expandSelfClosingTags pairs a close tag with the enclosing REAL opener first, so a self-closed tag nested inside a same-name element is still expanded",
  expandSelfClosingTags('<span class="sheet-a"><span name="attr_x" /></span><div><div name="attr_y"/></div>'),
  '<span class="sheet-a"><span name="attr_x"></span></span><div><div name="attr_y"></div></div>'
);

check(
  "expandSelfClosingTags never touches <script>/<style> contents, and leaves already-closed markup unchanged",
  expandSelfClosingTags('<style>.a{background:url(x.png)}/* <span/> */</style><script>var s = "<div/>";</script><div class="sheet-a"><span>x</span></div>'),
  '<style>.a{background:url(x.png)}/* <span/> */</style><script>var s = "<div/>";</script><div class="sheet-a"><span>x</span></div>'
);

check(
  "scopeSheetCss scopes each selector in a list under .charsheet — Roll20's real served CSS for Cyberpunk RED (raycw) turns 'input:focus, textarea:focus, button:focus' into exactly this",
  scopeSheetCss(`input:focus, textarea:focus, button:focus {
  outline: none;
}`),
  `.charsheet input:focus, .charsheet textarea:focus, .charsheet button:focus{
  outline: none;
}`
);

check(
  "scopeSheetCss leaves selectors that already mention .charsheet, and :root/html/body, unscoped",
  scopeSheetCss(`.ui-dialog .charsheet * { display: unset; }
.charsheet .sheet-a, .sheet-b { color: red; }
:root { --x: 1px; }
body { margin: 0; }`),
  `.ui-dialog .charsheet * { display: unset; }
.charsheet .sheet-a, .charsheet .sheet-b{ color: red; }
:root { --x: 1px; }
body { margin: 0; }`
);

check(
  "scopeSheetCss scopes inside @media/@supports, copies @import/@keyframes/@font-face and comments verbatim, and ignores braces/commas inside strings and :is()/[attr] groups",
  scopeSheetCss(`@import url("https://x/y.css");
/* a, b { } */
@media (max-width: 600px) { .sheet-a { x: 1; } }
@keyframes spin { from { a: 1; } to { a: 2; } }
@font-face { font-family: "F"; }
.sheet-a[title="x, {y}"], :is(.b, .c) { content: "}"; }`),
  `@import url("https://x/y.css");
/* a, b { } */
@media (max-width: 600px) { .charsheet .sheet-a{ x: 1; } }
@keyframes spin { from { a: 1; } to { a: 2; } }
@font-face { font-family: "F"; }
.charsheet .sheet-a[title="x, {y}"], .charsheet :is(.b, .c){ content: "}"; }`
);

check(
  "stripLocalLinks removes relative-path <link> tags (13th Age Glorantha's own base.css/app.css/sheet css — guaranteed 404s once installed) but keeps absolute, protocol-relative and single-quoted/unquoted remote ones",
  stripLocalLinks(
    "<head>" +
      '<link href="base.css" rel="stylesheet">' +
      "<link rel='stylesheet' href='./files/app.css'>" +
      "<link rel=stylesheet href=13th_Age_Glorantha.css>" +
      '<link href="https://fonts.googleapis.com/css?family=Cinzel" rel="stylesheet">' +
      "<link rel='stylesheet' href='//fonts.googleapis.com/css?family=Lato'>" +
      "</head>"
  ),
  "<head>" +
    '<link href="https://fonts.googleapis.com/css?family=Cinzel" rel="stylesheet">' +
    "<link rel='stylesheet' href='//fonts.googleapis.com/css?family=Lato'>" +
    "</head>"
);

check(
  "prefixSheetClasses prefixes a bare class token only when the sheet's OWN css declares the prefixed form and never references the bare form (Cyberpunk RED raycw's own authoring mismatch: class=\"character-mode\" in html, only .sheet-character-mode in its css)",
  prefixSheetClasses('<div class="character-mode">x</div>', ".sheet-character-mode { display: none; }"),
  '<div class="sheet-character-mode">x</div>'
);

check(
  "prefixSheetClasses leaves a bare class token untouched when the sheet's OWN css matches it bare (Blades in the Dark's real regression: its css targets .hider directly — prefixing broke every hide/show rule in the sheet at once, 1661px -> 17254px in the sandbox)",
  prefixSheetClasses('<div class="hider">x</div>', '.hider[value="0"] + div { display: none; }'),
  '<div class="hider">x</div>'
);

check(
  "prefixSheetClasses leaves a class token untouched when the sheet's css references it in neither bare nor prefixed form (default to no-op, not a guess)",
  prefixSheetClasses('<div class="mystery">x</div>', ".sheet-other { color: red; }"),
  '<div class="mystery">x</div>'
);

check(
  "prefixSheetClasses leaves an already-prefixed token untouched — idempotent, not doubled",
  prefixSheetClasses('<div class="sheet-2col">x</div>', ".sheet-2col { display: flex; }"),
  '<div class="sheet-2col">x</div>'
);

check(
  "prefixSheetClasses evaluates every token in a multi-class attribute independently against the sheet's own css, in order",
  prefixSheetClasses('<div class="action flex sheet-header">x</div>', ".sheet-action{} .flex{}"),
  '<div class="sheet-action flex sheet-header">x</div>'
);

check(
  "prefixSheetClasses handles single-quoted class attributes too (Cyberpunk RED raycw mixes both quote styles in the same file — e.g. its own class='character' tab wrapper)",
  prefixSheetClasses("<div class='character'>x</div>", ".sheet-character{}"),
  '<div class=\'sheet-character\'>x</div>'
);

check(
  "prefixSheetClasses never prefixes Roll20's own platform-chrome class names (ui-dialog/charsheet/charactersheet/sheetform/tab-pane) even if the sheet's own css happens to declare a sheet- prefixed form of one — these stay bare on the real platform (confirmed against Frecypha Isiy's own popout dialog chrome), and wrapCharsheet()'s ALREADY_WRAPPED_RE detection plus roll20-base.css's own base selectors depend on them staying unprefixed",
  prefixSheetClasses(
    '<div class="ui-dialog"><div class="charsheet"><form class="sheetform charactersheet tab-pane custom">x</form></div></div>',
    ".sheet-custom{} .sheet-ui-dialog{} .sheet-charsheet{}"
  ),
  '<div class="ui-dialog"><div class="charsheet"><form class="sheetform charactersheet tab-pane sheet-custom">x</form></div></div>'
);

check(
  "wrapCharsheet builds a real document shell (<html><head></head><body>...) around a bare body-fragment sheet (Numenera's own convention — no <html>/<body> at all), not just .ui-dialog/.charsheet divs — CardPanel.js's CSS <link> injection targets </head> with NO fallback if it's absent, so a fragment with no <head> silently gets zero CSS applied (confirmed live: this is why Numenera rendered completely unstyled even after roll20-base.css was bundled)",
  wrapCharsheet('<div class="sheet-3colrow"><input name="attr_character_name"></div>'),
  '<html><head></head><body><div class="ui-dialog"><div class="charsheet"><div class="sheet-3colrow"><input name="attr_character_name"></div></div></div></body></html>'
);

check(
  "wrapCharsheet wraps only the <body> content of a full-document sheet with no preview chrome of its own, leaving <head> untouched",
  wrapCharsheet('<html><head><title>x</title></head><body style="overflow: visible;"><div class="sheet-13G">hi</div></body></html>'),
  '<html><head><title>x</title></head><body style="overflow: visible;"><div class="ui-dialog"><div class="charsheet"><div class="sheet-13G">hi</div></div></div></body></html>'
);

check(
  "wrapCharsheet leaves body content untouched when it already embeds its own .ui-dialog/.charsheet preview chrome (13th Age Glorantha's real corpus file: a self-contained standalone-preview doc, not a bare fragment) — double-wrapping this shape broke its absolute-positioned header layout live (logo overlapping the tab bar) since Roll20's real platform never wraps an already-wrapped sheet either",
  wrapCharsheet(
    '<html><head></head><body><div class="ui-dialog" style="width:868px;"><div class="charsheet" id="root"><div class="sheet-13G">hi</div></div></div></body></html>'
  ),
  '<html><head></head><body><div class="ui-dialog" style="width:868px;"><div class="charsheet" id="root"><div class="sheet-13G">hi</div></div></div></body></html>'
);

// ── rollTemplateEngine.mjs ──────────────────────────────────────────────────

// Imperium Maledictum's real imtest template (trimmed to the parts exercised),
// including its own "{{#rollLess() superiority 1 }}" with a trailing space.
const IMTEST = `<div class="sheet-container">
  <p>++Incoming Transmission++</p>
  <h1>{{name}}: {{computed::result}}, {{computed::sl}} SL</h1>
  {{#rollGreater() computed::result 95}}<p>//<strong>Automatic Failure</strong></p>{{/rollGreater() computed::result 95}}
  {{#rollLess() computed::result 6}}<p>//<strong>Automatic Success</strong></p>{{/rollLess() computed::result 6}}
  {{#rollBetween() computed::result 6 95}}<p>//{{computed::sl_info}}</p>{{/rollBetween() computed::result 6 95}}
  {{#rollTotal() computed::critical 1}}<p><strong>//Critical</strong></p>{{/rollTotal() computed::critical 1}}
  <p>{{skill_name}}: {{skill_total}}%</p>
  <p>//{{computed::difficulty}}</p>
  {{#circumstances}}<p>//{{circumstances}}</p>{{/circumstances}}
  <p>Test adjusted to {{computed::skill_total}}%</p>
  {{#circumstances}}<p>//Unmodified roll: {{result}}</p>{{/circumstances}}
  {{#rollLess() superiority 1 }}{{#superiority}}<p>//Superiority: {{superiority}}</p>{{/superiority}}{{/rollLess() superiority 1 }}
  {{^damage}}<p>no damage</p>{{/damage}}
  <p>++End Transmission++</p>
  <div class="sheet-options">{{reroll}}</div>
</div>`;

const textOf = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

check(
  "RollTemplateEngine: Blades in the Dark's template — classes prefixed after it's filled in (holder {{type}} -> sheet-holder sheet-action; the roll chip's own classes untouched), its &#44; character references render as commas (not escaped again), and data-i18n text and data-i18n-alt come from the sheet's translations, untranslated keys left alone",
  RollTemplateEngine.renderRollTemplate(
    '<div class="holder {{type}}"><div class="zerodice1">{{zerodice}}</div><div class="zerodice2" data-i18n="zerodice"></div><img data-i18n-alt="hunt" src="x.png"/><span data-i18n="unknown"></span></div>',
    {
      name: "blades",
      fields: [{ key: "type", value: "action" }, { key: "zerodice", value: "\u0000roll:r0\u0000&#44; \u0000roll:r1\u0000 & <b>" }],
      rolls: {},
      translate: (key) => ({ zerodice: "Zero Dice — take the lowest", hunt: "Hunt" })[key] ?? key,
    }
  ),
  '<div class="sheet-rolltemplate-blades"><div class="sheet-holder sheet-action"><div class="sheet-zerodice1"><span class="inlinerollresult showtip tipsy-n-right" data-roll-key="r0"></span>&#44; <span class="inlinerollresult showtip tipsy-n-right" data-roll-key="r1"></span> &amp; &lt;b&gt;</div><div class="sheet-zerodice2" data-i18n="zerodice">Zero Dice — take the lowest</div><img data-i18n-alt="hunt" alt="Hunt" src="x.png"/><span data-i18n="unknown"></span></div></div>'
);

{
  // The exact message Imperium Maledictum's rollTest() passes to startRoll()
  // after @{character_name} and the ?{Difficulty} query are resolved.
  const message =
    "&{template:imtest} {{reroll=[^{reroll}](~per)}} {{name=@{character_name}}} {{skill_name=Presence}} " +
    "{{skill_total=[[45]]}} {{difficulty=[[20]]}} {{result=[[1d100]]}} {{sl=[[0]]}} {{sl_info=[[0]]}} " +
    "{{critical=[[0]]}} {{fumble=[[0]]}}{{superiority=0}}";
  const resolved = RollTemplateEngine.resolveAttributeRefs(message, { character_name: "Arabella Khairtai" });
  const parsed = RollTemplateEngine.parseRollMessage(resolved);
  const extracted = RollTemplateEngine.extractInlineRolls(parsed);
  check(
    "RollTemplateEngine: parses Imperium Maledictum's real startRoll message — template, fields in order, one server batch of 7 inline rolls, each field mapped to its roll",
    {
      template: parsed.template,
      keys: parsed.fields.map((f) => f.key),
      reroll: parsed.fields[0].value,
      formulas: extracted.rolls.map((r) => r.formula),
      resultRoll: extracted.fieldRolls.result,
    },
    {
      template: "imtest",
      keys: ["reroll", "name", "skill_name", "skill_total", "difficulty", "result", "sl", "sl_info", "critical", "fumble", "superiority"],
      reroll: "[^{reroll}](~per)",
      formulas: ["45", "20", "1d100", "0", "0", "0", "0"],
      resultRoll: "r2",
    }
  );

  // Server results + the script's finishRoll computed values for the second
  // Roll20 chat output in Imperium Maledictum's own sheet.png: "ARABELLA
  // KHAIRTAI: 51, // PRESENCE: 45% //ROUTINE (+20) TEST ADJUSTED TO 65%".
  const rolls = {
    r0: { result: 45, dice: [] }, r1: { result: 20, dice: [] }, r2: { result: 51, dice: [{ sides: 100, result: 51 }] },
    r3: { result: 0, dice: [] }, r4: { result: 0, dice: [] }, r5: { result: 0, dice: [] }, r6: { result: 0, dice: [] },
  };
  const html = RollTemplateEngine.renderRollTemplate(IMTEST, {
    name: "imtest",
    fields: extracted.fields,
    fieldRolls: extracted.fieldRolls,
    rolls,
    computed: { result: 51, sl: 1, sl_info: "Success", difficulty: "Routine (+20)", skill_total: 65, critical: 0, fumble: 0 },
    translate: (key) => ({ reroll: "Reroll" })[key] ?? key,
  });
  check(
    "RollTemplateEngine: renders imtest to the same text Roll20 shows in the sheet's own screenshot (computed values, helper sections incl. a trailing-space close tag, inverted section, translated reroll link)",
    textOf(html),
    "++Incoming Transmission++ Arabella Khairtai: 51 , 1 SL // Success Presence: % // Routine (+20) Test adjusted to 65 % //Superiority: 0 no damage ++End Transmission++ Reroll"
  );
  check(
    "RollTemplateEngine: output is wrapped in sheet-rolltemplate-<name>, and a plain {{field}} with an inline roll becomes an empty data-roll-key placeholder (numbers come from the server, never this HTML)",
    {
      wrapper: html.startsWith('<div class="sheet-rolltemplate-imtest">'),
      placeholder: html.includes('<span class="inlinerollresult showtip tipsy-n-right" data-roll-key="r0"></span>%'),
      link: html.includes('<a href="~per">Reroll</a>'),
    },
    { wrapper: true, placeholder: true, link: true }
  );
}

check(
  "RollTemplateEngine.splitRollModifiers: Roll20 cs/cf critical ranges leave the formula (the platform would count successes instead of totalling), >N/<N target numbers become the platform's inclusive cs, k/d shorthand becomes kh/dl",
  ["1d100cs<5cf>96", "5d6>4", "3d6<2", "4d6k3+2", "4d6d1", "1d20cs20cf1+5", "2d6"].map((f) => RollTemplateEngine.splitRollModifiers(f)),
  [
    { formula: "1d100", crit: { success: [{ cmp: "<", value: 5 }], fail: [{ cmp: ">", value: 96 }] } },
    { formula: "5d6cs>3", crit: null },
    { formula: "3d6cs<3", crit: null },
    { formula: "4d6kh3+2", crit: null },
    { formula: "4d6dl1", crit: null },
    { formula: "1d20+5", crit: { success: [{ cmp: "=", value: 20 }], fail: [{ cmp: "=", value: 1 }] } },
    { formula: "2d6", crit: null },
  ]
);

{
  // Warhammer Fantasy Roleplay 4e's {{roll=[[1d100cs<5cf>96]]}} with its
  // template's own {{#rollWasCrit() roll}} / {{#rollWasFumble() roll}}.
  const wfrpCrit = RollTemplateEngine.splitRollModifiers("1d100cs<5cf>96").crit;
  const render = (d100, crit) =>
    RollTemplateEngine.renderRollTemplate(
      "{{roll}}{{#rollWasCrit() roll}} CRIT{{/rollWasCrit() roll}}{{#rollWasFumble() roll}} FUMBLE{{/rollWasFumble() roll}}",
      {
        name: "wfrp",
        fields: [{ key: "roll", value: "\u0000roll:r0\u0000" }],
        fieldRolls: { roll: "r0" },
        rolls: { r0: { result: d100, dice: [{ sides: 100, result: d100 }], crit } },
      }
    );
  const summary = (html) => ({
    cls: /inlinerollresult showtip tipsy-n-right([^"]*)"/.exec(html)[1].trim(),
    text: textOf(html),
  });
  check(
    "RollTemplateEngine: crit/fumble honour the roll's own Roll20 ranges (Warhammer 4e: 01-05 critical, 96-100 fumble) in both the template helpers and the roll chip's class; without ranges a d100 only crits on 100",
    [summary(render(3, wfrpCrit)), summary(render(97, wfrpCrit)), summary(render(100, wfrpCrit)), summary(render(50, wfrpCrit)), summary(render(96, null))],
    [
      { cls: "fullcrit", text: "CRIT" },
      { cls: "fullfail", text: "FUMBLE" },
      { cls: "fullfail", text: "FUMBLE" },
      { cls: "", text: "" },
      { cls: "", text: "" },
    ]
  );
}

check(
  "RollTemplateEngine: a missing @{attr} becomes 0 inside an inline roll but empty elsewhere (a missing name must not read \"0\")",
  RollTemplateEngine.resolveAttributeRefs("{{name=@{character_name}}} {{r=[[1d20+@{bonus}]]}} {{n=@{nested}}}", { nested: "@{inner}", inner: "x" }),
  "{{name=}} {{r=[[1d20+0]]}} {{n=x}}"
);

{
  const tpl =
    "{{#rollWasCrit() atk}}CRIT{{/rollWasCrit() atk}}{{#rollWasFumble() atk}}FUMBLE{{/rollWasFumble() atk}}" +
    "{{#^rollWasCrit() atk}}normal{{/^rollWasCrit() atk}}{{#rollTotal() dmg 7}}seven{{/rollTotal() dmg 7}}";
  const render = (atkDice) =>
    textOf(
      RollTemplateEngine.renderRollTemplate(tpl, {
        name: "t",
        fields: [{ key: "atk", value: "x" }, { key: "dmg", value: "y" }],
        fieldRolls: { atk: "r0", dmg: "r1" },
        rolls: { r0: { result: 0, dice: atkDice }, r1: { result: 7, dice: [] } },
      })
    );
  check(
    "RollTemplateEngine: rollWasCrit/rollWasFumble look at the field's kept dice (a dropped max die doesn't count), rollTotal compares totals",
    [render([{ sides: 20, result: 20 }]), render([{ sides: 20, result: 1 }]), render([{ sides: 20, result: 20, kept: false }, { sides: 20, result: 9 }])],
    ["CRITseven", "FUMBLEnormalseven", "normalseven"]
  );
}

check(
  "RollTemplateEngine: Roll20's default template lists every field but name via allprops(), escaping field text",
  textOf(
    RollTemplateEngine.renderRollTemplate(RollTemplateEngine.DEFAULT_TEMPLATE_HTML, {
      name: "default",
      fields: [{ key: "name", value: "Fireball" }, { key: "Damage", value: "8d6 <b>fire</b>" }, { key: "Save", value: "DEX" }],
    })
  ),
  "Fireball Damage 8d6 &lt;b&gt;fire&lt;/b&gt; Save DEX"
);

check(
  "extractRollTemplates: keeps every <rolltemplate> by name with its classes prefixed like the sheet's (Imperium Maledictum: class=\"container\" styled as .sheet-container)",
  extractRollTemplates(
    '<div class="sheet-main">x</div><rolltemplate class="sheet-rolltemplate-imtest"><div class="container"><p>{{name}}</p></div></rolltemplate>' +
      "<rolltemplate class='sheet-rolltemplate-other'>{{a}}</rolltemplate>",
    ".sheet-rolltemplate-imtest .sheet-container { color: red; }"
  ),
  { imtest: '<div class="sheet-container"><p>{{name}}</p></div>', other: "{{a}}" }
);

check(
  "extractRollTemplateCss: keeps fonts first, then only roll-template/inline-roll rules (incl. inside @media), then the base CSS — never the rest of the sheet",
  extractRollTemplateCss(
    '@import url("https://fonts.test/a.css");\n.sheet-main { color: red; }\n.sheet-rolltemplate-imtest .sheet-container { color: blue; }\n@font-face { font-family: "F"; src: url(f.woff); }\n@media (max-width: 500px) { .sheet-main { x: 1; } .sheet-rolltemplate-imtest h1 { y: 2; } }\n.charsheet .inlinerollresult { z: 3; }',
    "/* base */"
  ),
  '@import url("https://fonts.test/a.css");\n@font-face { font-family: "F"; src: url(f.woff); }\n/* base */\n.sheet-rolltemplate-imtest .sheet-container { color: blue; }\n@media (max-width: 500px){.sheet-rolltemplate-imtest h1 { y: 2; }\n}\n.charsheet .inlinerollresult { z: 3; }'
);

// ── propertyStore.js (async — runs last) ────────────────────────────────────

// A CardAPI stand-in shaped like the real host (src/CardAPI.js): async calls,
// *Many take arrays of { name, value }, and change events reach only
// Subscribe()d names — which the test fires by hand via emit().
// Like the REAL bridge (cardSandbox.js), there is no scoped
// Properties.GetProperties unless scopedGetProperties is set — only
// Properties.Global.GetProperties(parentId). A fake that always had the
// scoped one hid a live bug: the store fell back to a request per field.
function fakeHostApi(initial, { failGetProperties = false, scopedGetProperties = false } = {}) {
  const props = new Map(Object.entries(initial).map(([name, value]) => [name, { id: "id_" + name, name, value }]));
  const subs = {};
  const calls = [];
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const loadAll = async (label) => { calls.push(label); await tick(); if (failGetProperties) throw new Error("nope"); return [...props.values()]; };
  return {
    calls,
    props,
    cardId: "card-1",
    emit: (name, prop) => (subs[name] || []).forEach((cb) => cb(prop)),
    Properties: {
      ...(scopedGetProperties ? { GetProperties: () => loadAll(["GetProperties"]) } : {}),
      Global: { GetProperties: (parentId) => loadAll(["Global.GetProperties", parentId]) },
      Get: async (name) => { calls.push(["Get", name]); await tick(); return props.get(name) ?? null; },
      GetMany: async (names) => { calls.push(["GetMany", names]); await tick(); return names.map((n) => props.get(n)).filter(Boolean); },
      Init: async (name, value) => { calls.push(["Init", name]); await tick(); if (!props.has(name)) props.set(name, { name, value }); },
      InitMany: async (list) => { calls.push(["InitMany", list.map((p) => p.name)]); await tick(); for (const p of list) if (!props.has(p.name)) props.set(p.name, { ...p }); },
      Set: async (name, value) => { calls.push(["Set", name, value]); await tick(); props.set(name, { name, value }); },
      SetMany: async (list) => { calls.push(["SetMany", list.map((p) => [p.name, p.value])]); await tick(); for (const p of list) props.set(p.name, { ...p }); },
      Remove: async (name) => { calls.push(["Remove", name]); props.delete(name); },
      Subscribe: (name, cb) => { (subs[name] = subs[name] || []).push(cb); },
      Unsubscribe: () => {},
      List: { Add: async (name) => { calls.push(["List.Add", name]); }, Update: async (name) => { calls.push(["List.Update", name]); } },
    },
  };
}
const { PropertyStore } = globalThis.Roll20Compat;

{
  const host = fakeHostApi({ str: "34", tab: "page1" });
  const api = PropertyStore.wrap(host);
  const [str, missing, many] = await Promise.all([api.Properties.Get("str"), api.Properties.Get("never_set"), api.Properties.GetMany(["str", "tab", "nope"])]);
  check(
    "PropertyStore: loads the card once with GetProperties, then answers Get/GetMany locally — including properties that don't exist (the host never caches a miss)",
    { str: str?.value, missing, many: many.map((p) => p.value), calls: host.calls },
    { str: "34", missing: null, many: ["34", "page1"], calls: [["Global.GetProperties", "card-1"]] }
  );
}

{
  const host = fakeHostApi({ existing: "x" });
  const api = PropertyStore.wrap(host);
  await Promise.all([api.Properties.Init("existing", "default"), api.Properties.Init("a", "1"), api.Properties.Init("b", "2")]);
  const [a, existing] = [await api.Properties.Get("a"), await api.Properties.Get("existing")];
  await api.Properties.Set("a", 1);
  const beforeChange = host.calls.filter(([m]) => !m.endsWith("GetProperties"));
  await api.Properties.Set("b", "3");
  check(
    "PropertyStore: Init keeps a sheet default locally and sends nothing (like Roll20, an untouched attribute isn't stored — Warhammer 4e Character Sheet's first open was 3542 Adds); a Set equal to the default stays local, the first real change creates it",
    { a: a?.value, existing: existing?.value, beforeChange, calls: host.calls.filter(([m]) => !m.endsWith("GetProperties")) },
    { a: "1", existing: "x", beforeChange: [], calls: [["SetMany", [["b", "3"]]]] }
  );
}

{
  const host = fakeHostApi({ str: "34", str_bonus: "3" });
  const api = PropertyStore.wrap(host);
  await Promise.all([api.Properties.Set("str", 34), api.Properties.Set("str_bonus", "4"), api.Properties.Set("wounds", "9"), api.Properties.Set("str_bonus", "5")]);
  check(
    "PropertyStore: Set calls in the same tick become ONE SetMany, skipping values unchanged as strings (34 vs \"34\") with the last write per name winning, all sent as strings",
    host.calls.filter(([m]) => !m.endsWith("GetProperties")),
    [["SetMany", [["str_bonus", "5"], ["wounds", "9"]]]]
  );
}

{
  const host = fakeHostApi({ repeating_skills: '[{"id":"r1","fields":{}}]' });
  const api = PropertyStore.wrap(host);
  await Promise.all([api.Properties.Init("repeating_weapons", "[]"), api.Properties.Init("repeating_skills", "[]")]);
  await api.Properties.List.Add("repeating_weapons", {});
  await api.Properties.List.Update("repeating_weapons", "x", {});
  await api.Properties.List.Add("repeating_skills", {});
  check(
    "PropertyStore: the first List operation on a repeating section's local-only list creates it and waits until the host sees it (List.* on a missing property is lost); later ones, and lists already on the server, go straight through",
    host.calls.filter(([m]) => !m.endsWith("GetProperties")),
    [["InitMany", ["repeating_weapons"]], ["Get", "repeating_weapons"], ["List.Add", "repeating_weapons"], ["List.Update", "repeating_weapons"], ["List.Add", "repeating_skills"]]
  );
}

{
  const host = fakeHostApi({ tab: "page1" });
  const api = PropertyStore.wrap(host);
  await api.Properties.Get("tab");
  await api.Properties.Get("created_later");
  host.emit("tab", { id: "id_tab", name: "tab", value: "page2" });
  host.emit("created_later", { id: "id_new", name: "created_later", value: "7" });
  const [tab, created] = await Promise.all([api.Properties.Get("tab"), api.Properties.Get("created_later")]);
  host.emit("tab", null);
  const removed = await api.Properties.Get("tab");
  check(
    "PropertyStore: stays current from the card's property events — another client's update, a property created after it was looked up as missing, and a removal",
    { tab: tab?.value, created: created?.value, removed },
    { tab: "page2", created: "7", removed: null }
  );
}

{
  // WFRP4CharSheet's version migration: setAttrs({version: 0}) over "" must
  // be sent (a loose "" == 0 dropped it, and the script re-wrote it forever),
  // sent as a string (the host's own Set compares with == too), and read back
  // as the number the script wrote — even after the backend echoes "0" — since
  // the script re-runs until typeof version is "number".
  const host = fakeHostApi({ version: "" });
  const api = PropertyStore.wrap(host);
  await api.Properties.Set("version", 0);
  host.emit("version", { id: "id_version", name: "version", value: "0" });
  const afterEcho = await api.Properties.Get("version");
  check(
    "PropertyStore: a write of 0 over \"\" is sent (as \"0\"), and reads back as the number 0 even after the backend echoes \"0\"",
    { calls: host.calls.filter(([m]) => !m.endsWith("GetProperties")), value: afterEcho?.value, type: typeof afterEcho?.value },
    { calls: [["SetMany", [["version", "0"]]]], value: 0, type: "number" }
  );
}

{
  // After a reload the backend's value is the string "0"; the script writes
  // the number 0 again — no network call, but the local type updates so the
  // script's typeof check passes and the migration stops.
  const host = fakeHostApi({ version: "0" });
  const api = PropertyStore.wrap(host);
  await api.Properties.Set("version", 0);
  const value = (await api.Properties.Get("version"))?.value;
  check(
    "PropertyStore: re-writing a stored \"0\" as the number 0 sends nothing but reads back as a number",
    { calls: host.calls.filter(([m]) => !m.endsWith("GetProperties")), value, type: typeof value },
    { calls: [], value: 0, type: "number" }
  );
}

{
  const host = fakeHostApi({ str: "34" }, { failGetProperties: true });
  const api = PropertyStore.wrap(host);
  const originalWarn = console.warn;
  console.warn = () => {};
  const [str, bonus] = await Promise.all([api.Properties.Get("str"), api.Properties.Get("bonus")]);
  await Promise.all([api.Properties.Init("a", "1"), api.Properties.Init("b", "2"), api.Properties.Set("str", 35), api.Properties.Set("c", 3)]);
  console.warn = originalWarn;
  check(
    "PropertyStore: if the card can't be loaded it still batches — reads in a tick become ONE GetMany, Inits ONE InitMany, Sets ONE SetMany (never a host round trip per field)",
    { str: str?.value, bonus, calls: host.calls },
    {
      str: "34",
      bonus: null,
      calls: [["Global.GetProperties", "card-1"], ["GetMany", ["str", "bonus"]], ["InitMany", ["a", "b"]], ["SetMany", [["str", "35"], ["c", "3"]]]],
    }
  );
}

{
  const host = fakeHostApi({ str: "34" }, { scopedGetProperties: true });
  const api = PropertyStore.wrap(host);
  await api.Properties.Get("str");
  check(
    "PropertyStore: loads with the scoped Properties.GetProperties when the bridge has it, otherwise Properties.Global.GetProperties(cardId) — one request either way",
    host.calls,
    [["GetProperties"]]
  );
}

check(
  "RollTemplateEngine: wrapInRoll20Message puts a sheet's template in Roll20's chat message box (padding 5px 5px 4px 45px), which templates like Blades in the Dark's (margin: 0 -5px -4px -45px) are written to cancel",
  RollTemplateEngine.wrapInRoll20Message('<div class="sheet-rolltemplate-blades">x</div>'),
  '<div class="textchatcontainer"><div class="message rollresult" style="padding:5px 5px 4px 45px"><div class="sheet-rolltemplate-blades">x</div></div></div>'
);
check(
  "RollTemplateEngine: wrapInRoll20Message with padded: false — the box without the padding, for templates that just sit inside it",
  RollTemplateEngine.wrapInRoll20Message('<div class="sheet-rolltemplate-imtest">x</div>', { padded: false }),
  '<div class="textchatcontainer"><div class="message rollresult" style="padding:0"><div class="sheet-rolltemplate-imtest">x</div></div></div>'
);

// Which templates are written to cancel Roll20's message padding (and so need it):
// a negative LEFT margin in a rule of that template.
{
  const cancels = (css, name) => RollTemplateEngine.cancelsMessagePadding(css, name);
  check("cancelsMessagePadding: Blades in the Dark's .sheet-holder (margin: 0 -5px -4px -45px)",
    cancels(".sheet-rolltemplate-bitd .sheet-holder { margin: 0 -5px -4px -45px; }", "bitd"), true);
  check("cancelsMessagePadding: margin-left: -45px",
    cancels(".sheet-rolltemplate-x > div { color: red; margin-left: -45px }", "x"), true);
  check("cancelsMessagePadding: two-value shorthand (left is the second)",
    cancels(".sheet-rolltemplate-x div { margin: -5px -45px }", "x"), true);
  check("cancelsMessagePadding: in a selector list, inside @media",
    cancels("@media (min-width: 1px) { .a, .sheet-rolltemplate-x .b { margin: 0 0 0 -40px } }", "x"), true);
  check("cancelsMessagePadding: Imperium Maledictum (width: 100%, margins 0 / 5px) doesn't",
    cancels(".sheet-rolltemplate-imtest, .sheet-rolltemplate-imbasic { width: 100%; } .sheet-rolltemplate-imtest .sheet-container h1 { margin: 0; padding: 0 5px; } .sheet-rolltemplate-imtest .sheet-container *:first-child { margin-top: 5px; }", "imtest"), false);
  check("cancelsMessagePadding: a negative margin that isn't left (margin-top, the bottom of a shorthand) doesn't",
    cancels(".sheet-rolltemplate-x a { margin-top: -5px } .sheet-rolltemplate-x b { margin: 0 0 -4px 0 }", "x"), false);
  check("cancelsMessagePadding: another template's rule, or one whose name only starts the same, doesn't",
    cancels(".sheet-rolltemplate-other .h { margin-left: -45px } .sheet-rolltemplate-x-big .h { margin-left: -45px }", "x"), false);
  check("cancelsMessagePadding: no CSS", cancels(null, "x"), false);
}

// Roll20's row context: inside a repeating row's change/clicked handler,
// "repeating_<section>_<field>" (no row id) means that row. Imperium
// Maledictum's specialisation Total is computed exactly that way.
{
  const rows = new Set(["3f2a9c0e1b2d4e5f8a7b6c5d4e3f2a1b"]);
  const opts = (context) => ({ context, isKnownRow: (section, id) => section === "specialisations" && rows.has(id) });
  const sections = ["specialisations", "powers"];
  const row = { section: "specialisations", rowId: "3f2a9c0e1b2d4e5f8a7b6c5d4e3f2a1b" };
  check(
    "resolveRepeatingKey: a key without a row id means the handler's current row",
    SheetWorkerLogic.resolveRepeatingKey("repeating_specialisations_specialisation_total", sections, opts(row)),
    { section: "specialisations", rowId: "3f2a9c0e1b2d4e5f8a7b6c5d4e3f2a1b", field: "specialisation_total" }
  );
  check(
    "resolveRepeatingKey: an explicit existing row id is kept, even inside a row's handler",
    SheetWorkerLogic.resolveRepeatingKey("repeating_specialisations_3f2a9c0e1b2d4e5f8a7b6c5d4e3f2a1b_specialisation_name", sections, opts(row)),
    { section: "specialisations", rowId: "3f2a9c0e1b2d4e5f8a7b6c5d4e3f2a1b", field: "specialisation_name" }
  );
  check(
    "resolveRepeatingKey: a Roll20-style row id (leading -) is explicit, e.g. a new row from generateRowID()",
    SheetWorkerLogic.resolveRepeatingKey("repeating_specialisations_-newrow1_specialisation_name", sections, opts(row)),
    { section: "specialisations", rowId: "-newrow1", field: "specialisation_name" }
  );
  check(
    "resolveRepeatingKey: another section's key keeps the old reading (the context is for its own section only)",
    SheetWorkerLogic.resolveRepeatingKey("repeating_powers_abc_power_total", sections, opts(row)),
    { section: "powers", rowId: "abc", field: "power_total" }
  );
  check(
    "resolveRepeatingKey: outside any row's handler, the old reading",
    SheetWorkerLogic.resolveRepeatingKey("repeating_specialisations_specialisation_total", sections, opts(null)),
    { section: "specialisations", rowId: "specialisation", field: "total" }
  );
  check(
    "resolveRepeatingKey: a plain attribute is not repeating",
    SheetWorkerLogic.resolveRepeatingKey("athletics", sections, opts(row)),
    null
  );
}

// Roll20's Pictos icon font is commercial, so it isn't bundled: text set in
// it showed as the raw letters ("y" for a gear, "3" for a check mark).
check(
  "PictosLogic.isPictosFont: only when Pictos is the font actually asked for first (not pictos-three/pictos-custom, which are other fonts)",
  ['pictos', '"Pictos", sans-serif', "'pictos'", 'Georgia, pictos', 'pictos-three', 'pictos-custom', ''].map(PictosLogic.isPictosFont),
  [true, true, true, false, false, false, false]
);
check(
  "PictosLogic.mapText: known glyphs become Unicode symbols (3 check mark, & plus, + circled plus, x hammer and wrench, y gear, i info, p pencil, _ minus), surrounding whitespace dropped",
  ["3", "&", "+", "x", "y", "i", "p", "_", " y "].map(PictosLogic.mapText),
  ["✓", "+", "⊕", "⚒", "⚙", "ℹ", "✎", "−", "⚙"]
);
check(
  "PictosLogic.mapText: null (left as authored) for unknown glyphs, empty text and anything longer than a few icons",
  ["Q", "3Q", "", "   ", "yyyy", "Settings"].map(PictosLogic.mapText),
  [null, null, null, null, null, null]
);
check("PictosLogic.mapText: a short run of known glyphs maps each one", PictosLogic.mapText("&_"), "+−");
// Glyphs drawn with CSS content (WFRP 4e: .repcontrol_add:before { content: "&" }).
check(
  "PictosLogic.mapContent: a quoted content value of known glyphs (as declared or computed), else null",
  ['"&"', "'p'", ' "y" ', '"Q"', "none", "normal", '"&"x', "", null].map(PictosLogic.mapContent),
  ["+", "✎", "⚙", null, null, null, null, null, null]
);
check(
  "PictosLogic.pseudoTargets: the parts of a selector list ending in ::before/::after, with the element selector they apply to",
  PictosLogic.pseudoTargets(".sheet-wfrp-wrapper .repcontrol button.repcontrol_add:before, .a::after, .b, :is(.c, .d)::before, ::before"),
  [
    { base: ".sheet-wfrp-wrapper .repcontrol button.repcontrol_add", pseudo: "before" },
    { base: ".a", pseudo: "after" },
    { base: ":is(.c, .d)", pseudo: "before" },
    { base: "*", pseudo: "before" },
  ]
);

console.log(failures === 0 ? "\nAll smoke checks passed." : `\n${failures} smoke check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
