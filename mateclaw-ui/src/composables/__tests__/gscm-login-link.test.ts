// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { useMarkdownRenderer } from '../useMarkdownRenderer'

const { renderMarkdown } = useMarkdownRenderer()
const url = 'https://gscm-adapter.maxnerva.cloud/gscm-login/'

describe('GSCM chat links', () => {
  it.each([url, url + '#' + 'A'.repeat(43), url.replace('gscm-login', 'gscm-files') + '#' + 'A'.repeat(43)])('keeps chat open for %s', (href) => {
    const html = renderMarkdown(`[登录 GSCM](${href})`)
    expect(html).toContain(`href="${href}"`)
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
  })

  it.each([
    url + '?next=https://other.example',
    url + '#bad',
    url.replace('gscm-login', 'gscm-files'),
    url.replace('/gscm-login/', '/gscm-login/other'),
    url.replace('.cloud/', '.cloud.other.example/'),
    url.replace('https:', 'http:'),
    '/api/v1/files/generated/example',
  ])('leaves other link behavior intact for %s', (href) => {
    expect(renderMarkdown(`[链接](${href})`)).not.toContain('target="_blank"')
  })
})
