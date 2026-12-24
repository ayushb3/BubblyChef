/**
 * Token guard (issue #747, last ticket of Goal 3 / spec issue #739).
 *
 * Three rules that keep font faces and colours behind the design tokens in
 * `src/app/globals.css`, so a new component can't quietly re-introduce the
 * ~136 inline `fontFamily` declarations and ~40 raw hex literals the token
 * sweep removed.
 *
 *   token-guard/no-inline-font-family   `fontFamily:` in a style object
 *   token-guard/no-raw-hex-colour       '#ffb5c5', 'text-[#ff9aa2]', 'var(--x, #fff)'
 *   token-guard/no-light-only-colour  'bg-white', 'text-gray-500', 'rgba(0,0,0,.4)'
 *
 * The third (issue #920) keeps out colours that do not flip in dark mode. It
 * reads string and template literals only, so comments are free. Not covered:
 * the bare keywords `white` / `black` (SVG masks need them), `oklch()` and other
 * colour functions, and class names assembled at runtime.
 *
 * Wired in `eslint.config.mjs`, scoped to `src/components` and `src/app`, with
 * the allowlist (tests, SVG sprite and brand art) written out there.
 *
 * Plain CommonJS so both ESLint's flat config and Jest (the rule's own test)
 * can load it without a transform.
 */

const FONT_PROPERTY_NAMES = new Set(['fontFamily', 'font-family'])

// 3, 4, 6 or 8 digit hex, not glued to a word, an entity (`&#x27;`), or a path.
const HEX_COLOUR = /(?<![\w&/])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![\w-])/g

/**
 * A 3 or 4 digit all-numeric match (`#289`, `#1234`) is far more likely an
 * issue reference in a string than the colours #289 / #123 4. Those count only
 * when the whole string is the colour.
 */
function isLikelyIssueReference(match, whole) {
  return /^#\d{3,4}$/.test(match) && whole.trim() !== match
}

// A Tailwind colour utility carrying white, black or a palette step. Variants
// (`hover:`), opacity (`/60`) and `!` sit outside the match.
const UTILITY =
  '(?:bg|text|border(?:-(?:bs|be|[xytrblse]))?|ring(?:-offset)?|outline|divide|from|via|to|fill|stroke|' +
  'text-shadow|mask-(?:(?:[xytrbl]|linear|radial|conic)-)?(?:from|via|to)|' +
  'shadow|inset-shadow|inset-ring|drop-shadow|accent|caret|decoration|placeholder)'
const PALETTE =
  '(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|' +
  'blue|indigo|violet|purple|fuchsia|pink|rose|mauve|olive|mist|taupe)'
const LIGHT_ONLY_CLASS = new RegExp(
  `(?<![A-Za-z0-9-])${UTILITY}-(?:(?:white|black|${PALETTE}-\\d{2,3})(?![\\w-])|\\[(?:white|black)\\])`,
  'g',
)

// `_` may come before: it is the space in `shadow-[0_2px_0_rgba(0,0,0,0.2)]`.
// `rgb(from var(--x) ...)` derives from a token, so it is left alone.
const COLOUR_FUNCTION = /(?<![A-Za-z0-9-])(?:rgba?|hsla?)\((?!\s*from\s+var\()/g

/** Calls `check(node, text)` for every string and template literal chunk. */
function stringVisitors(check) {
  return {
    Literal(node) {
      if (typeof node.value === 'string') check(node, node.value)
    },
    TemplateElement(node) {
      check(node, node.value.cooked ?? node.value.raw)
    },
  }
}

function propertyName(node) {
  if (node.computed) return null
  if (node.key.type === 'Identifier') return node.key.name
  if (node.key.type === 'Literal' && typeof node.key.value === 'string') return node.key.value
  return null
}

const noInlineFontFamily = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow inline fontFamily; use the font utility classes.' },
    schema: [],
    messages: {
      inlineFont:
        'Inline fontFamily bypasses the font tokens. Drop it and use a class instead: ' +
        '`font-sans` (Nunito, the app face) or `font-pixel` (Pixelify Sans, in-world ' +
        'elements only). h1-h4 already get Quicksand from the base layer in globals.css.',
    },
  },
  create(context) {
    return {
      Property(node) {
        const name = propertyName(node)
        if (name !== null && FONT_PROPERTY_NAMES.has(name)) {
          context.report({ node, messageId: 'inlineFont' })
        }
      },
    }
  },
}

const noRawHexColour = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow raw hex colours; use the theme CSS variables.' },
    schema: [],
    messages: {
      rawHex:
        "Raw hex colour '{{hex}}'. Use a token: `var(--color-bg|surface|border|text|muted|" +
        'primary|primary-dark|accent|accent-dark|on-primary|coral)`, a signal token ' +
        '(`--color-fresh|expiring|expired|error|success|warn|tip`), or a dish token ' +
        '(`--color-dish-main|side-1|side-2`). In Tailwind write `text-[var(--color-text)]`; ' +
        'in a style prop write `color: "var(--color-text)"`. Drop any `, #hex` fallback ' +
        'inside var(). SVG sprite and brand art is allowlisted in eslint.config.mjs.',
    },
  },
  create(context) {
    function check(node, text) {
      for (const found of text.matchAll(HEX_COLOUR)) {
        if (isLikelyIssueReference(found[0], text)) continue
        context.report({ node, messageId: 'rawHex', data: { hex: found[0] } })
      }
    }
    return stringVisitors(check)
  },
}

const noLightOnlyColour = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow colours that do not flip in dark mode; use the theme tokens.' },
    schema: [],
    messages: {
      lightClass:
        "'{{found}}' does not flip in dark mode. Use a token from globals.css, as in " +
        '`bg-[var(--color-surface)]`: `--color-surface|paper` (cards, fields), ' +
        '`--color-text|muted`, `--color-on-primary` (on a primary fill), `--color-on-fill` ' +
        '(ink on a pastel fill), `--color-border|border-strong|field-outline|outline|hairline`, ' +
        '`--color-backdrop`, or a signal set (`--color-error|success|warn|info|alert-*`).',
      colourFunction:
        "Literal '{{found}}...)' does not flip in dark mode. Use a token from globals.css: " +
        '`var(--color-outline|hairline|backdrop|surface|text)`, `var(--shadow-soft|pop)`, or ' +
        '`color-mix(in srgb, var(--color-...) 40%, transparent)`. A new colour is a new ' +
        'token there, with a dark value.',
    },
  },
  create(context) {
    function check(node, text) {
      for (const [messageId, pattern] of [
        ['lightClass', LIGHT_ONLY_CLASS],
        ['colourFunction', COLOUR_FUNCTION],
      ]) {
        for (const found of text.matchAll(pattern)) {
          context.report({ node, messageId, data: { found: found[0] } })
        }
      }
    }
    return stringVisitors(check)
  },
}

module.exports = {
  meta: { name: 'token-guard' },
  rules: {
    'no-inline-font-family': noInlineFontFamily,
    'no-raw-hex-colour': noRawHexColour,
    'no-light-only-colour': noLightOnlyColour,
  },
}
