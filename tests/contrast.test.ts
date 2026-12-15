// Text contrast in the panel (fishbone guide §9): 4.5:1 for all text, the 9.5px fact labels and pill ink
// included, and 3:1 for state marks, in Orca's default light and dark palettes. The palettes are the ones the
// panel's mock paints with (makeMock's ORCA_THEME, used for screenshots and scripts/check-panel.mjs), and the
// mixing shares (ink, tint, header wash) are read from the panel's own CSS, so the numbers here are the numbers
// the panel draws.
import { assert, test } from 'orca/testing'
// @ts-ignore node typings are not shipped with Orca's test kit
import { readFileSync } from 'node:fs'

const html: string = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8')

type Rgb = [number, number, number]
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb
const hexOf = (c: Rgb): string => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
// color-mix(in srgb, a share%, b)
const mix = (a: string, b: string, share: number): string => { const x = rgb(a), y = rgb(b); return hexOf([0, 1, 2].map((i) => x[i] * share + y[i] * (1 - share)) as Rgb) }
const lum = (hex: string): number => {
  const [r, g, b] = rgb(hex).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4) })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const ratio = (a: string, b: string): number => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05) }

// The two palettes in makeMock: `const ORCA_THEME = light ? { … } : { … };`
const themeSrc = /const ORCA_THEME = light\s*\?\s*\{([^}]*)\}\s*:\s*\{([^}]*)\}/.exec(html)
const parse = (body: string): Record<string, string> => Object.fromEntries([...body.matchAll(/'?([a-z-]+)'?:\s*'(#[0-9a-f]{6})'/gi)].map((m) => [m[1], m[2].toLowerCase()]))
const share = (re: RegExp, what: string): number => { const m = re.exec(html); if (!m) throw new Error(`the panel's CSS no longer has ${what}`); return +m[1] / 100 }
const hex = (re: RegExp, what: string): string => { const m = re.exec(html); if (!m) throw new Error(`the panel's CSS no longer has ${what}`); return m[1].toLowerCase() }

const INK = share(/--fb-warning-ink:\s*color-mix\(in srgb, var\(--fb-warning\) (\d+)%, var\(--fb-fg\)\)/, 'the -ink recipe')
const TINT = share(/\.attn \{[^}]*background: color-mix\(in srgb, var\(--fb-warning\) (\d+)%, var\(--fb-bg\)\)/, 'the callout tint')
const WASH = share(/--fb-header-wash:\s*color-mix\(in srgb, var\(--fb-accent\) (\d+)%/, 'the header wash')
const AVATAR = share(/\.prov-av \{[^}]*background: color-mix\(in srgb, var\(--id-openrouter\) (\d+)%/, "the provider initial's tint")
const AVATAR_INK = share(/\.prov-av \{[^}]*color: color-mix\(in srgb, var\(--id-openrouter\) (\d+)%/, "the provider initial's ink")

const palettes = [
  ['light', themeSrc ? parse(themeSrc[1]) : {}, {
    info: hex(/:root \{[^}]*--fb-info:\s*(#[0-9a-f]{6})/i, 'the info colour'),
    openrouter: hex(/--id-openrouter:\s*(#[0-9a-f]{6})/i, "OpenRouter's mark"),
    deepseek: hex(/--id-deepseek:\s*(#[0-9a-f]{6})/i, "DeepSeek's mark"),
  }],
  ['dark', themeSrc ? parse(themeSrc[2]) : {}, {
    info: hex(/html\.dark \{[^}]*--fb-info:\s*(#[0-9a-f]{6})/i, 'the dark info colour'),
    openrouter: hex(/html:not\(\.light\) \{[^}]*--id-openrouter:\s*(#[0-9a-f]{6})/i, "OpenRouter's dark mark"),
    deepseek: hex(/html:not\(\.light\) \{[^}]*--id-deepseek:\s*(#[0-9a-f]{6})/i, "DeepSeek's dark mark"),
  }],
] as const

const SUCCESS = hex(/--fb-success:\s*(#[0-9a-f]{6})/i, 'the success colour')
const WARNING = hex(/--fb-warning:\s*(#[0-9a-f]{6})/i, 'the warning colour')

test('the panel mock carries both of Orca default palettes', () => {
  assert.ok(themeSrc, 'makeMock still defines ORCA_THEME for light and dark')
  for (const [name, c] of palettes) for (const k of ['background', 'foreground', 'card', 'muted', 'muted-foreground', 'primary', 'primary-foreground', 'destructive']) assert.ok(c[k], `${name} has --orca-${k}`)
})

for (const [name, c] of palettes) {
  const surfaces: Record<string, string> = {
    'the panel': c.background,
    'a card': c.card,
    'a tile or well': c.muted,
    "the header's wash": mix(c.primary, c.background, WASH),
  }
  const status: Record<string, string> = { success: SUCCESS, warning: WARNING, danger: c.destructive, info: palettes.find(([n]) => n === name)![2].info }
  const marks = palettes.find(([n]) => n === name)![2]

  test(`${name}: text and the 9.5px fact labels reach 4.5:1 on every surface`, () => {
    for (const [sName, s] of Object.entries(surfaces)) {
      for (const [tName, t] of [['text', c.foreground], ['muted text and fact labels', c['muted-foreground']]]) {
        const r = ratio(t, s)
        assert.ok(r >= 4.5, `${name}: ${tName} ${t} on ${sName} (${s}) is ${r.toFixed(2)}:1; need 4.5:1`)
      }
    }
  })

  test(`${name}: status ink reaches 4.5:1 on its own tint and on every surface`, () => {
    for (const [hue, fill] of Object.entries(status)) {
      const ink = mix(fill, c.foreground, INK)
      const tint = mix(fill, c.background, TINT)
      const onTint = ratio(ink, tint)
      assert.ok(onTint >= 4.5, `${name}: ${hue} ink ${ink} on its tint ${tint} is ${onTint.toFixed(2)}:1; need 4.5:1`)
      // Buttons and plain text sit on the tints too (Try again inside an error callout).
      const fg = ratio(c.foreground, tint)
      assert.ok(fg >= 4.5, `${name}: text on the ${hue} tint ${tint} is ${fg.toFixed(2)}:1; need 4.5:1`)
      for (const [sName, s] of Object.entries(surfaces)) {
        const r = ratio(ink, s)
        assert.ok(r >= 4.5, `${name}: ${hue} ink ${ink} on ${sName} (${s}) is ${r.toFixed(2)}:1; need 4.5:1`)
      }
    }
  })

  test(`${name}: the headline pill, the primary button and the provider initials reach 4.5:1`, () => {
    const pill = ratio(c['primary-foreground'], c.primary)
    assert.ok(pill >= 4.5, `${name}: the accent pill is ${pill.toFixed(2)}:1; need 4.5:1`)
    for (const [p, id] of [['OpenRouter', marks.openrouter], ['DeepSeek', marks.deepseek]]) {
      for (const [sName, s] of [['a card', c.card], ['the panel', c.background]]) {
        const ink = mix(id, c.foreground, AVATAR_INK)
        const bg = mix(id, s, AVATAR)
        const r = ratio(ink, bg)
        assert.ok(r >= 4.5, `${name}: the ${p} initial ${ink} on ${bg} (over ${sName}) is ${r.toFixed(2)}:1; need 4.5:1`)
      }
    }
  })

  test(`${name}: chart bars and alert icons reach 3:1 against their backgrounds`, () => {
    assert.match(html, /\.attn > svg \{[^}]*color: var\(--fb-warning-ink\)/)
    assert.match(html, /\.attn\.danger > svg \{[^}]*color: var\(--fb-danger-ink\)/)
    for (const [what, mark, surface] of [
      ['chart bars on the panel', status.info, c.background],
      ['chart bars on a card', status.info, c.card],
      ['warning icon', mix(WARNING, c.foreground, INK), mix(WARNING, c.background, TINT)],
      ['danger icon', mix(c.destructive, c.foreground, INK), mix(c.destructive, c.background, TINT)],
    ]) {
      const r = ratio(mark, surface)
      assert.ok(r >= 3, `${name}: ${what} ${mark} on ${surface} is ${r.toFixed(2)}:1; need 3:1`)
    }
  })
}
