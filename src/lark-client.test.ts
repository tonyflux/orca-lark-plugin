import { afterEach, assert, test } from 'orca/testing'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveLarkCliBinary, runCliCommand } from './lark-client'

const originalPath = process.env.PATH
const originalMarker = process.env.LARK_CLI_TEST_MARKER
let directory = ''

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH
  else process.env.PATH = originalPath
  if (originalMarker === undefined) delete process.env.LARK_CLI_TEST_MARKER
  else process.env.LARK_CLI_TEST_MARKER = originalMarker
  if (directory) rmSync(directory, { recursive: true, force: true })
})

test('discovers CLI on PATH and preserves environment when running it', async () => {
  if (process.platform === 'win32') return
  directory = mkdtempSync(join(tmpdir(), 'lark-cli-test-'))
  const bin = join(directory, 'lark-cli')
  writeFileSync(bin, '#!/bin/sh\nprintf "{\\"marker\\":\\"%s\\"}" "$LARK_CLI_TEST_MARKER"\n', { mode: 0o755 })
  process.env.PATH = directory
  process.env.LARK_CLI_TEST_MARKER = 'present'
  assert.equal(resolveLarkCliBinary(), bin)
  const result = await runCliCommand(bin, [])
  assert.equal(result.ok, true)
  assert.equal(result.parsed?.marker, 'present')
})
