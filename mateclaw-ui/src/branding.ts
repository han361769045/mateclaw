import { inject, type InjectionKey } from 'vue'
import { settingsApi } from '@/api'

export interface Branding {
  readonly name: string
  readonly logoUrl: string
  readonly faviconUrl: string
}

const defaults: Branding = {
  name: 'MateClaw',
  logoUrl: '/logo/mateclaw_logo_s.png',
  faviconUrl: '/logo/favicon.ico',
}

export const brandingKey: InjectionKey<Branding> = Symbol('branding')
export const useBranding = () => inject(brandingKey, defaults)

export async function loadBranding(): Promise<Branding> {
  try {
    const { data } = await settingsApi.getBranding()
    const logo = data?.logoUrl?.trim()
    return {
      name: data?.name?.trim() || defaults.name,
      logoUrl: logo || defaults.logoUrl,
      faviconUrl: logo || defaults.faviconUrl,
    }
  } catch {
    return defaults
  }
}
