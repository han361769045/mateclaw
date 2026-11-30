/**
 * scripts/branding.cjs — Vite plugin for build-time white-label branding.
 *
 * Reads brand settings from branding.config.json (or BRAND_* env overrides)
 * and replaces hardcoded "MateClaw" strings in all built files — source code
 * stays untouched.
 *
 * Supported env overrides:
 *   BRAND_NAME, BRAND_TAGLINE, BRAND_TEAM, BRAND_COPYRIGHT,
 *   BRAND_APP_ID, BRAND_GITHUB_URL, BRAND_LOGO_FILE
 */
'use strict'

const fs = require('fs')
const path = require('path')
const { loadEnv } = require('vite')

function loadBrandConfig(rootDir) {
  const configPath = path.join(rootDir, 'branding.config.json')
  let config = {}
  if (fs.existsSync(configPath)) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
  }

  const repoRoot = path.resolve(rootDir, '..')
  const env = loadEnv('production', repoRoot, 'BRAND_')
  const logoFile = env.BRAND_LOGO_FILE || config.logoFile || 'mateclaw_logo_s.png'
  let logoPath
  if (env.BRAND_LOGO_FILE || logoFile !== 'mateclaw_logo_s.png') {
    const repoPath = path.resolve(repoRoot, logoFile)
    // Earlier builds accepted a filename from the desktop public/logo directory.
    logoPath = fs.existsSync(repoPath) || path.basename(logoFile) !== logoFile
      ? repoPath : path.join(rootDir, 'public', 'logo', logoFile)
    if (!/\.png$/i.test(logoPath) || !fs.statSync(logoPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('BRAND_LOGO_FILE must point to an existing PNG image')
    }
  }
  return {
    name:           env.BRAND_NAME        || config.name        || 'MateClaw',
    tagline:        env.BRAND_TAGLINE     || config.tagline     || 'AI Personal Assistant',
    team:           env.BRAND_TEAM        || config.team        || 'MateClaw Team',
    copyright:      env.BRAND_COPYRIGHT   || config.copyright   || 'Copyright © 2026 MateClaw Team',
    appId:          env.BRAND_APP_ID      || config.appId       || 'vip.mate.mateclaw',
    githubUrl:      env.BRAND_GITHUB_URL  || config.githubUrl   || 'https://github.com/matevip/mateclaw',
    logoPath,
  }
}

/**
 * Build the string-replacement table.
 *
 * Order matters: longer/more-specific patterns are replaced first to avoid
 * partial matches (e.g. "MateClaw Team" before "MateClaw").
 */
const escapeHtml = value => value.replace(/[&<>"'{}]/g, c => '&#' + c.charCodeAt(0) + ';')
// The existing strings appear in single-, double- and backtick-quoted JavaScript.
const escapeJs = value => value.replace(/[\u0000-\u001f\u2028\u2029'"\\`$]/g,
  c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))

function buildReplacements(brand, escape = value => value) {
  const replacements = []

  const team = brand.team === 'MateClaw Team' ? brand.name + ' Team' : brand.team
  const copyright = brand.copyright.replace('MateClaw Team', () => team)
  // 1. Copyright line (most specific)
  replacements.push([
    'Copyright © 2026 MateClaw Team',
    escape(copyright),
  ])

  // 2. Team name
  replacements.push(['MateClaw Team', escape(team)])

  // 3. GitHub URLs
  replacements.push([
    'https://github.com/matevip/mateclaw/issues',
    escape(brand.githubUrl + '/issues'),
  ])
  replacements.push([
    'https://github.com/matevip/mateclaw',
    escape(brand.githubUrl),
  ])

  // 4. Tagline
  replacements.push([
    'AI Personal Assistant',
    escape(brand.tagline),
  ])

  // 5. Split-span brand name in App.vue template:
  //    <span class="mate">Mate</span><span class="claw">Claw</span>
  //    Replace the inner text so styling classes are preserved but the text
  //    changes. We split the brand name: first half gets "mate" class, second
  //    half gets "claw" class. If it's a single word, it all goes in "mate".
  const letters = Array.from(brand.name)
  const half = Math.ceil(letters.length / 2)
  const firstPart = escape(letters.slice(0, half).join(''))
  const secondPart = escape(letters.slice(half).join(''))
  replacements.push([
    '>Mate</span><span class="claw">Claw<',
    '>' + firstPart + '</span><span class="claw">' + secondPart + '<',
  ])

  // 6. Brand name (catch-all, must come last)
  //    Only replace the exact word "MateClaw", not "mateclaw" (lowercase,
  //    which is used in H2 database paths and Spring Boot properties that
  //    are coupled with the server and must NOT change).
  replacements.push(['MateClaw', escape(brand.name)])

  return replacements
}

// Match original source once so a brand containing "MateClaw" is not replaced twice.
function replacer(replacements) {
  const values = new Map(replacements)
  const tokens = [...values.keys()].map(key => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp(tokens.join('|'), 'g')
  return source => source.replace(pattern, token => values.get(token))
}

/**
 * Vite plugin entry point.
 *
 * Usage in vite.config.ts:
 *   import { brandingPlugin } from './scripts/branding.cjs'
 *   plugins: [brandingPlugin()]
 */
function brandingPlugin(options) {
  options = options || {}
  var rootDir = options.rootDir || process.cwd()
  var brand = loadBrandConfig(rootDir)
  const html = replacer(buildReplacements(brand, escapeHtml))
  const js = replacer(buildReplacements(brand, escapeJs))
  const logo = 'logo/mateclaw_logo_s.png'

  var isDefault =
    brand.name === 'MateClaw' &&
    brand.tagline === 'AI Personal Assistant' &&
    brand.team === 'MateClaw Team'

  if (!isDefault) {
    console.log('[branding] White-label build: "' + brand.name + '" (tagline: "' + brand.tagline + '")')
  }

  return {
    name: 'mateclaw-branding',
    enforce: 'pre',

    // Transform JS/TS/Vue source before compilation
    transform: function (code, id) {
      if (id.includes('node_modules') || id.includes('?')) return null
      // Only process source files that might contain brand strings.
      if (!/\.(ts|js|vue|cjs|mjs)$/.test(id)) return null
      var result = id.endsWith('.vue') ? html(code) : js(code)
      return result !== code ? { code: result, map: null } : null
    },

    // Transform index.html
    transformIndexHtml: html,
    configureServer(server) {
      if (!options.renderer || !brand.logoPath) return
      server.middlewares.use('/' + logo, (_req, res) => {
        res.setHeader('Content-Type', 'image/png')
        res.end(fs.readFileSync(brand.logoPath))
      })
    },
    generateBundle() {
      if (options.renderer && brand.logoPath) {
        this.emitFile({ type: 'asset', fileName: logo, source: fs.readFileSync(brand.logoPath) })
      }
    },
  }
}

module.exports = { brandingPlugin: brandingPlugin, loadBrandConfig: loadBrandConfig, buildReplacements: buildReplacements }
