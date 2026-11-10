import { afterEach, describe, expect, it, vi } from 'vitest'
import { discoverModels } from '../../../src/main/providers/model-discovery'

afterEach(() => vi.unstubAllGlobals())

describe('model discovery', () => {
  it('requests the provider model endpoint and returns valid unique IDs', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'first' }, { id: 'first' }, { id: 'second' }, { id: 'fake-secret' }, { id: null }] })))
    vi.stubGlobal('fetch', fetchMock)
    expect(await discoverModels({ baseURL: 'https://api.example.com/v1/', apiKey: 'fake-secret' })).toEqual(['first', 'second'])
    expect(fetchMock).toHaveBeenCalledWith('https://api.example.com/v1/models', expect.objectContaining({ headers: { Authorization: 'Bearer fake-secret' }, redirect: 'error' }))
  })
  it('does not reveal upstream error bodies and rejects unsafe endpoints', async () => {
    const fetchMock = vi.fn(async () => new Response('fake-secret upstream details', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(discoverModels({ baseURL: 'https://api.example.com', apiKey: 'fake-secret' })).rejects.toThrow('API Key 无效')
    await expect(discoverModels({ baseURL: 'http://api.example.com', apiKey: 'fake-secret' })).rejects.toThrow('HTTPS')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('rejects malformed lists', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: {} }))))
    await expect(discoverModels({ baseURL: 'https://api.example.com', apiKey: 'fake-secret' })).rejects.toThrow('模型列表响应无效')
  })
})
