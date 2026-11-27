import { describe, expect, it } from 'vitest'
import {
  instanceKey,
  instanceNameFromKey,
  normalizePrefix,
  probeKey,
} from '@/storage/adapter-kit.js'

describe('normalizePrefix', () => {
  it('keeps an empty prefix empty', () => {
    expect(normalizePrefix('')).toBe('')
  })

  it('adds one trailing slash when missing and keeps an existing one', () => {
    expect(normalizePrefix('docs')).toBe('docs/')
    expect(normalizePrefix('docs/')).toBe('docs/')
    expect(normalizePrefix('a/b')).toBe('a/b/')
  })
})

describe('instanceKey', () => {
  it('is the name and .json, relative to the adapter root', () => {
    expect(instanceKey('paywall')).toBe('paywall.json')
    expect(instanceKey('x_1-2')).toBe('x_1-2.json')
  })

  it('returns null for a name that breaks the rule', () => {
    for (const bad of ['', 'Paywall', '../x', 'a/b', '-a', 'a b', 'a.json', 'x'.repeat(65)]) {
      expect(instanceKey(bad)).toBeNull()
    }
    expect(instanceKey('x'.repeat(64))).toBe(`${'x'.repeat(64)}.json`)
  })
})

describe('instanceNameFromKey', () => {
  it('gives the name of an instance document', () => {
    expect(instanceNameFromKey('paywall.json')).toBe('paywall')
  })

  it('is the inverse of instanceKey', () => {
    expect(instanceNameFromKey(instanceKey('onboarding') ?? '')).toBe('onboarding')
  })

  it('answers null for the init probe file', () => {
    expect(instanceNameFromKey('.openchameleon-init')).toBeNull()
  })

  it('answers null for a lock file', () => {
    expect(instanceNameFromKey('paywall.json.lock')).toBeNull()
  })

  it('answers null for a nested key, which a prefixed key looks like to the library', () => {
    expect(instanceNameFromKey('sub/paywall.json')).toBeNull()
    expect(instanceNameFromKey('docs/paywall.json')).toBeNull()
  })

  it('answers null for a key whose name breaks the rule', () => {
    expect(instanceNameFromKey('Paywall.json')).toBeNull()
    expect(instanceNameFromKey('.json')).toBeNull()
    expect(instanceNameFromKey('-a.json')).toBeNull()
    expect(instanceNameFromKey('a b.json')).toBeNull()
  })

  it('answers null for other extensions', () => {
    expect(instanceNameFromKey('paywall.txt')).toBeNull()
    expect(instanceNameFromKey('paywall')).toBeNull()
  })
})

describe('probeKey', () => {
  it('is the probe file name, relative to the adapter root, and is never an instance', () => {
    expect(probeKey()).toBe('.openchameleon-init')
    expect(instanceNameFromKey(probeKey())).toBeNull()
  })
})
