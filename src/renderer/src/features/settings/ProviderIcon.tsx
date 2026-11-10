import React from 'react'
import deepseekIcon from '../../assets/providers/deepseek.ico'
import moonshotIcon from '../../assets/providers/moonshot.ico'
import minimaxIcon from '../../assets/providers/minimax.ico'
import zhipuIcon from '../../assets/providers/zhipu.png'
import openaiIcon from '../../assets/providers/openai.svg'
import { Icon } from '../../components/icons'

export type ProviderBrand = { tone: 'deepseek' | 'openai' | 'moonshot' | 'zhipu' | 'minimax' | 'other' }

export function providerBrand(name = '', baseURL = ''): ProviderBrand {
  const text = `${name} ${baseURL}`.toLowerCase()
  if (text.includes('deepseek')) return { tone: 'deepseek' }
  if (name.trim().toLowerCase() === 'openai' || baseURL.toLowerCase().includes('api.openai.com')) return { tone: 'openai' }
  if (text.includes('moonshot') || text.includes('kimi')) return { tone: 'moonshot' }
  if (text.includes('zhipu') || text.includes('bigmodel') || name.includes('智谱')) return { tone: 'zhipu' }
  if (text.includes('minimax')) return { tone: 'minimax' }
  return { tone: 'other' }
}

export function ProviderIcon({ name, baseURL, size = 'medium' }: { name?: string; baseURL?: string; size?: 'small' | 'medium' }): React.JSX.Element {
  const brand = providerBrand(name, baseURL)
  const image = brand.tone === 'deepseek' ? deepseekIcon
    : brand.tone === 'openai' ? openaiIcon
      : brand.tone === 'moonshot' ? moonshotIcon
        : brand.tone === 'zhipu' ? zhipuIcon
          : brand.tone === 'minimax' ? minimaxIcon : null
  return image
    ? <span className={`provider-logo provider-logo-${brand.tone} provider-logo-${size}`} aria-hidden="true"><img src={image} alt="" /></span>
    : <span className={`provider-logo provider-logo-${brand.tone} provider-logo-${size}`} aria-hidden="true"><Icon name="globe" size={18} /></span>
}
