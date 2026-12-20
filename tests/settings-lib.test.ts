import { describe, expect, test } from 'bun:test'
import { check, parseRules, phpRegex } from '../src/lib/rules'
import { privateIp, publicHost, publicUrl } from '../src/lib/remote'
import { useResolver } from '../src/lib/dns'
import { branchOk, newSecret, parseRepo, sign, tarballUrl, verifySignature } from '../src/lib/github'

describe('rules', () => {
  test('parses pipes and keeps regex intact', () => {
    expect(parseRules('required|string|max:20')).toEqual([
      { name: 'required', args: [] },
      { name: 'string', args: [] },
      { name: 'max', args: ['20'] },
    ])
    expect(parseRules('required|regex:/^(a|b)$/|max:3')).toEqual([
      { name: 'required', args: [] },
      { name: 'regex', args: ['/^(a|b)$/'] },
      { name: 'max', args: ['3'] },
    ])
    expect(parseRules('in:paper,purpur')).toEqual([{ name: 'in', args: ['paper', 'purpur'] }])
  })

  test('required and nullable', () => {
    expect(check('', 'required|string', 'Jar')).toBe('Jar is required.')
    expect(check('', 'nullable|string|max:5', 'Jar')).toBeNull()
    expect(check('', 'string|max:5', 'Jar')).toBeNull()
  })

  test('numbers, strings and booleans', () => {
    expect(check('abc', 'required|integer', 'Port')).toBe('Port must be a whole number.')
    expect(check('1.5', 'required|integer', 'Port')).toBe('Port must be a whole number.')
    expect(check('1.5', 'required|numeric|max:2', 'Ratio')).toBeNull()
    expect(check('80', 'required|integer|min:1024', 'Port')).toBe('Port must be at least 1024.')
    expect(check('70000', 'required|integer|between:1024,65535', 'Port')).toBe('Port must be between 1024 and 65535.')
    expect(check('toolongname', 'required|string|max:5', 'Name')).toBe('Name must be at most 5 characters.')
    expect(check('ab', 'string|min:3', 'Name')).toBe('Name must be at least 3 characters.')
    expect(check('yes', 'boolean', 'Flag')).toBe('Flag must be true or false.')
    expect(check('1', 'boolean', 'Flag')).toBeNull()
    expect(check('false', 'boolean', 'Flag')).toBeNull()
  })

  test('in and regex', () => {
    expect(check('forge', 'required|in:paper,purpur', 'Type')).toBe('Type must be one of paper, purpur.')
    expect(check('paper', 'required|in:paper,purpur', 'Type')).toBeNull()
    expect(check('server.jar', 'required|regex:/^([\\w\\d._-]+)(\\.jar)$/', 'Jar')).toBeNull()
    expect(check('server.zip', 'required|regex:/^([\\w\\d._-]+)(\\.jar)$/', 'Jar')).toBe("Jar isn't in the right format.")
    expect(check('ABC', 'regex:/^[a-z]+$/i', 'Code')).toBeNull()
    expect(phpRegex('/[/')).toBeNull()
    expect(check('x', 'regex:/[/', 'Broken')).toBeNull()
  })
})

describe('remote', () => {
  test('private addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '224.0.0.1'])
      expect(privateIp(ip)).toBe(true)
    for (const ip of ['1.1.1.1', '45.137.98.20', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) expect(privateIp(ip)).toBe(false)
  })

  test('hosts are checked after DNS resolution', async () => {
    useResolver({
      resolve4: async (h) => ({ 'files.oldhost.com': ['45.137.98.20'], 'sneaky.example.com': ['127.0.0.1'] })[h] ?? [],
      resolve6: async (h) => ({ 'v6sneaky.example.com': ['fd00::5'] })[h] ?? [],
      resolveCname: async () => [],
      resolveSrv: async () => [],
      resolveTxt: async () => [],
    })
    try {
      expect(await publicHost('files.oldhost.com')).toEqual(['45.137.98.20'])
      await expect(publicHost('sneaky.example.com')).rejects.toThrow('private network')
      await expect(publicHost('v6sneaky.example.com')).rejects.toThrow('private network')
      await expect(publicHost('localhost')).rejects.toThrow()
      await expect(publicHost('192.168.0.4')).rejects.toThrow('private network')
      await expect(publicHost('nothing.example.com')).rejects.toThrow("couldn't find")
      await expect(publicUrl('ftp://files.oldhost.com/x')).rejects.toThrow('http and https')
      await expect(publicUrl('http://[::1]/x')).rejects.toThrow('private network')
      expect((await publicUrl('https://files.oldhost.com/world.zip')).hostname).toBe('files.oldhost.com')
    } finally {
      useResolver()
    }
  })
})

describe('github', () => {
  test('signature check is exact', () => {
    const body = '{"zen":"hi"}'
    const sig = sign('whsec_abc', body)
    expect(verifySignature('whsec_abc', body, sig)).toBe(true)
    expect(verifySignature('whsec_abd', body, sig)).toBe(false)
    expect(verifySignature('whsec_abc', body + ' ', sig)).toBe(false)
    expect(verifySignature('whsec_abc', body, sig.replace('sha256=', 'sha1='))).toBe(false)
    expect(verifySignature('whsec_abc', body, 'sha256=zz')).toBe(false)
    expect(verifySignature('whsec_abc', body, undefined)).toBe(false)
  })

  test('repo names and urls', () => {
    expect(parseRepo('survivalsmp/server-config')).toBe('survivalsmp/server-config')
    expect(parseRepo('https://github.com/survivalsmp/server-config.git')).toBe('survivalsmp/server-config')
    expect(parseRepo('github.com/a/b/')).toBe('a/b')
    expect(parseRepo('not a repo')).toBeNull()
    expect(parseRepo('a/..')).toBeNull()
    expect(branchOk('main')).toBe(true)
    expect(branchOk('feature/x')).toBe(true)
    expect(branchOk('../x')).toBe(false)
    expect(tarballUrl('a/b', 'feature/x')).toBe('https://codeload.github.com/a/b/tar.gz/feature/x')
    expect(newSecret()).toMatch(/^whsec_[A-Za-z0-9]{24}$/)
  })
})
