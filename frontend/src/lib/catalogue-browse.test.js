/* catalogue/browse/ (scripts/catalogue/build.mjs) lists the catalogue for contributors. It used to
   show every still inline, thousands of the licensed pictures on a few pages: a gallery of the
   media, which the licence does not allow. The pages are text, with a plain link per picture. */
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const DIR = fileURLToPath(new URL('../../../catalogue/browse/', import.meta.url))
const pages = readdirSync(DIR).filter(f => f.endsWith('.md'))

describe('catalogue/browse', () => {
  it('shows no picture inline, on any page', () => {
    expect(pages.length).toBeGreaterThan(1)
    for (const f of pages) {
      const md = readFileSync(DIR + f, 'utf8')
      expect(md, f).not.toMatch(/<img\b/i)
      expect(md, f).not.toMatch(/!\[[^\]]*\]\(/)
    }
  })

  it('links each exercise to its JSON and bundled frame picture when present', () => {
    const md = readFileSync(DIR + 'back.md', 'utf8')
    const rows = md.split('\n').filter(l => /^\| \[\d+\]/.test(l))
    expect(rows.length).toBeGreaterThan(10)
    for (const row of rows.slice(0, 5)) {
      const id = /^\| \[(\d+)\]\(\.\.\/exercises\/(\d+)\.json\)/.exec(row)
      expect(id && id[1]).toBe(id && id[2])
    }
    const withPic = rows.find(r => r.includes('[picture](../media/frames/'))
    expect(withPic).toBeTruthy()
  })
})
