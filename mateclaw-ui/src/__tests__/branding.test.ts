import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import { brandingKey, loadBranding } from '@/branding'
import BrandName from '@/components/common/BrandName.vue'
import { applyLocale, i18n, setBrandName } from '@/i18n'

const getBranding = vi.hoisted(() => vi.fn())
vi.mock('@/api', () => ({ settingsApi: { getBranding } }))

afterEach(() => getBranding.mockReset())

describe('deployment branding', () => {
  it('keeps the bundled logo and favicon when no custom logo is configured', async () => {
    getBranding.mockResolvedValue({ data: { name: 'Custom', logoUrl: null } })
    expect(await loadBranding()).toEqual({
      name: 'Custom', logoUrl: '/logo/mateclaw_logo_s.png', faviconUrl: '/logo/favicon.ico',
    })
  })

  it('can start against an older server without a branding endpoint', async () => {
    getBranding.mockRejectedValue(new Error('404'))
    expect((await loadBranding()).name).toBe('MateClaw')
  })

  it('applies the same custom logo to the favicon and preserves literal names in both languages', async () => {
    const name = "研发 @{A} & <Partner's>"
    const logoUrl = '/api/v1/settings/branding/logo.png'
    getBranding.mockResolvedValue({ data: { name, logoUrl } })
    const brand = await loadBranding()
    expect(brand).toEqual({ name, logoUrl, faviconUrl: logoUrl })
    const host = document.createElement('div')
    const app = createApp(BrandName).provide(brandingKey, brand)
    app.mount(host)
    try {
      expect(host.textContent).toBe(name)
      expect(host.childElementCount).toBe(0)
    } finally {
      app.unmount()
    }
    const { t } = (i18n as unknown as { global: { t: (key: string) => string } }).global
    setBrandName(brand.name)
    await applyLocale('zh-CN')
    expect(t('app.title')).toBe(name + ' - AI 助手')
    await applyLocale('en-US')
    expect(t('settings.aboutTitle')).toBe('About ' + name)
  })
})
