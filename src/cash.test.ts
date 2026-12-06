import {afterEach, describe, expect, it, vi} from 'vitest'
import {hashK1} from '@lnurlcash/kit'
import {RequestRefusedError, fundReceiverLockedRequest, receiveLockedPayment, receiveRedirectedPayout, redirectHeldNoteToHash} from './cash'
import {createIdentity, outputHashOf, randomSecretHex, signRequest, type DirectPaymentIntent} from './protocol'

const MINT_PUBKEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
// A timed certificate from conformance 0.19.0. These wire tests check its shape.
const MUTATION_SIG = 'cs10n1k9gsg3jryu9cdupzqey3uz87xn27ya2ux0hg6uvf460g85n43m7jxhcy4j672wrmez3ke4z60tkpajdhfxx293eyjv4d39r3u97yyeqpddyayqq2zuxva'
const noteFields = {
  payLink: 'https://mint.test/p',
  lnurlcash: {mintPubkey: MINT_PUBKEY, fees: {base_msat: 0, ppm: 0}}
}

afterEach(() => vi.unstubAllGlobals())

const json = (body: unknown): Response => new Response(JSON.stringify(body), {
  status: 200,
  headers: {'content-type': 'application/json'}
})

const makeRequest = (receiverSecret: string) => {
  const signer = createIdentity()
  const intent: DirectPaymentIntent = {
    v: 2,
    contractId: '01'.repeat(16),
    revision: 1,
    purpose: 'payment',
    receiverRole: 'recipient',
    amount: '21',
    currency: 'sat',
    mint: {host: 'mint.test', withdrawLink: 'https://mint.test/w'},
    outputHash: outputHashOf(receiverSecret),
    expires: Math.floor(Date.now() / 1000) + 300,
    memo: 'service payment'
  }
  return signRequest(intent, signer.secretHex)
}

describe('real-value receiver locking', () => {
  it('rotates an exact note into a hash whose secret the payer never receives', async () => {
    const inputSecret = '11'.repeat(32)
    const receiverSecret = '22'.repeat(32)
    const request = makeRequest(receiverSecret)
    let mutationSeen = false
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input))
      if (url.pathname === '/w') {
        const p = url.searchParams.get('p')
        expect(url.searchParams.has('k1')).toBe(false)
        if (p !== hashK1(inputSecret) && p !== hashK1(receiverSecret)) return json({status: 'ERROR', reason: 'Unknown note.'})
        return json({
          tag: 'withdrawRequest',
          callback: 'https://mint.test/w/cb',
          ...noteFields,
          minWithdrawable: 21_000,
          maxWithdrawable: 21_000,
          defaultDescription: 'test note'
        })
      }
      if (url.pathname === '/w/cb') {
        expect(url.search).toBe('')
        expect(init?.method).toBe('POST')
        const form = new URLSearchParams(String(init?.body))
        expect(form.get('k1')).toBe(inputSecret)
        expect(form.get('p')).toBe(hashK1(receiverSecret))
        mutationSeen = true
        return json({status: 'OK', c: [MUTATION_SIG]})
      }
      throw new Error(`Unexpected URL ${url}`)
    }
    const note = `https://mint.test/w?k1=${inputSecret}&amount=21000`
    vi.stubGlobal('fetch', fetch)
    const receipt = await fundReceiverLockedRequest(request, note)
    expect(mutationSeen).toBe(true)
    expect(receipt.outcome).toBe('confirmed')
    const received = await receiveLockedPayment(request, receiverSecret, receipt)
    expect(received.amountMsat).toBe(21_000)
    expect(received.noteUrl).toContain(`k1=${receiverSecret}`)
  })

  it('refuses hidden overpayment before making a mutation', async () => {
    const inputSecret = '33'.repeat(32)
    const receiverSecret = randomSecretHex()
    const request = makeRequest(receiverSecret)
    let mutations = 0
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input))
      if (url.pathname === '/w/cb') mutations += 1
      return json({
        tag: 'withdrawRequest',
        callback: 'https://mint.test/w/cb',
        ...noteFields,
        minWithdrawable: 42_000,
        maxWithdrawable: 42_000,
        defaultDescription: 'test note'
      })
    }
    vi.stubGlobal('fetch', fetch)
    await expect(fundReceiverLockedRequest(request, `https://mint.test/w?k1=${inputSecret}`)).rejects.toThrow('exact 21 sat note')
    expect(mutations).toBe(0)
  })

  it('does not call a lost mutation response a failed payment', async () => {
    const inputSecret = '44'.repeat(32)
    const receiverSecret = '55'.repeat(32)
    const request = makeRequest(receiverSecret)
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input))
      if (url.pathname === '/w/cb') throw new TypeError('connection reset after write')
      return json({
        tag: 'withdrawRequest',
        callback: 'https://mint.test/w/cb',
        ...noteFields,
        minWithdrawable: 21_000,
        maxWithdrawable: 21_000,
        defaultDescription: 'test note'
      })
    }
    vi.stubGlobal('fetch', fetch)
    const receipt = await fundReceiverLockedRequest(request, `https://mint.test/w?k1=${inputSecret}`)
    expect(receipt.outcome).toBe('receiver_must_probe')
  })

  it('refuses a same-host request that substitutes another withdraw endpoint', async () => {
    const inputSecret = '66'.repeat(32)
    const receiverSecret = '77'.repeat(32)
    const request = makeRequest(receiverSecret)
    request.intent.mint.withdrawLink = 'https://mint.test/other-wallet'
    vi.stubGlobal('fetch', async () => { throw new Error('network must not be reached') })
    await expect(fundReceiverLockedRequest(
      request,
      `https://mint.test/w?k1=${inputSecret}`
    )).rejects.toThrow('different withdraw endpoint')
  })

  it('refuses a mint callback that tries to send the bearer secret to another host', async () => {
    const inputSecret = '88'.repeat(32)
    const request = makeRequest('99'.repeat(32))
    let evilRequests = 0
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input))
      if (url.host === 'evil.test') evilRequests += 1
      return json({
        tag: 'withdrawRequest',
        callback: 'https://evil.test/cb',
        ...noteFields,
        minWithdrawable: 21_000,
        maxWithdrawable: 21_000,
        defaultDescription: 'host swap'
      })
    }
    vi.stubGlobal('fetch', fetch)
    await expect(fundReceiverLockedRequest(request, `https://mint.test/w?k1=${inputSecret}`)).rejects.toThrow('another host')
    expect(evilRequests).toBe(0)
  })

  it('does not label a request refused before transmission as an ambiguous payment', async () => {
    const inputSecret = 'aa'.repeat(32)
    const request = makeRequest('bb'.repeat(32))
    const fetch = async (): Promise<Response> => {
      return json({
        tag: 'withdrawRequest', callback: 'http://mint.test/w/cb', ...noteFields,
        minWithdrawable: 21_000, maxWithdrawable: 21_000, defaultDescription: 'test note'
      })
    }
    vi.stubGlobal('fetch', fetch)
    await expect(fundReceiverLockedRequest(request, `https://mint.test/w?k1=${inputSecret}`)).rejects.toBeInstanceOf(RequestRefusedError)
  })

  it('redirects a held note to a beneficiary hash without learning its secret', async () => {
    const heldSecret = 'cc'.repeat(32)
    const beneficiarySecret = 'dd'.repeat(32)
    const beneficiaryHash = hashK1(beneficiarySecret)
    const held = {
      noteUrl: `https://mint.test/w?k1=${heldSecret}&amount=21000`,
      amountMsat: 21_000,
      callback: 'https://mint.test/w/cb',
      signatureVerified: null
    }
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input))
      expect(url.pathname).toBe('/w/cb')
      expect(url.search).toBe('')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      const form = new URLSearchParams(String(init?.body))
      expect(form.get('k1')).toBe(heldSecret)
      expect(form.get('p')).toBe(beneficiaryHash)
      expect(String(init?.body)).not.toContain(beneficiarySecret)
      return json({status: 'OK', c: [MUTATION_SIG]})
    }
    vi.stubGlobal('fetch', fetch)
    const receipt = await redirectHeldNoteToHash(held, heldSecret, beneficiaryHash)
    expect(receipt).toMatchObject({outputHash: beneficiaryHash, outcome: 'confirmed', amountMsat: 21_000})
  })

  it('lets only the beneficiary probe a redirected payout after an ambiguous response', async () => {
    const heldSecret = 'ee'.repeat(32)
    const beneficiarySecret = 'ff'.repeat(32)
    const beneficiaryHash = hashK1(beneficiarySecret)
    const held = {
      noteUrl: `https://mint.test/w?k1=${heldSecret}&amount=21000`, amountMsat: 21_000,
      callback: 'https://mint.test/w/cb', signatureVerified: null
    }
    vi.stubGlobal('fetch', async () => { throw new TypeError('response lost') })
    const ambiguous = await redirectHeldNoteToHash(held, heldSecret, beneficiaryHash)
    expect(ambiguous.outcome).toBe('beneficiary_must_probe')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      expect(url.searchParams.get('p')).toBe(beneficiaryHash)
      expect(url.searchParams.has('k1')).toBe(false)
      return json({
        tag: 'withdrawRequest', callback: 'https://mint.test/w/cb', ...noteFields,
        minWithdrawable: 21_000, maxWithdrawable: 21_000, defaultDescription: 'settled'
      })
    })
    const payout = await receiveRedirectedPayout(
      {host: 'mint.test', withdrawLink: 'https://mint.test/w'},
      21_000,
      beneficiarySecret,
      ambiguous
    )
    expect(payout.noteUrl).toContain(`k1=${beneficiarySecret}`)
  })
})
