import { randomBytes } from 'node:crypto'
import { PrivateKey } from '@hiero-ledger/sdk'
import { describe, expect, it } from 'vitest'
import { parseEnvFile, renderEnvFile } from './env-file.ts'

function messageOf(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected an error')
}

describe('renderEnvFile', () => {
  it('writes one NAME=value line per entry, in order, ending with a newline', () => {
    expect(
      renderEnvFile([
        ['LAB_ACCOUNT_ID', '0.0.1234'],
        ['LOCAL_MODEL', 'llama3.2:3b'],
      ]),
    ).toBe('LAB_ACCOUNT_ID=0.0.1234\nLOCAL_MODEL=llama3.2:3b\n')
  })

  it('carries the key, token and password formats setup writes, unchanged', () => {
    const entries: [string, string][] = [
      ['POLICY_KEY', PrivateKey.generateED25519().toStringDer()],
      ['HEDERA_OPERATOR_KEY', PrivateKey.generateECDSA().toStringDer()],
      ['POLICY_SIGNER_TOKEN', randomBytes(32).toString('hex')],
      ['PROBONO_POLICY_KEY', PrivateKey.generateED25519().publicKey.toStringRaw()],
    ]
    expect(parseEnvFile(renderEnvFile(entries))).toEqual(Object.fromEntries(entries))
  })

  it.each(['$', '"', "'", '`', ' ', '#', '\\', ';', '|', '&', '\n', '\r', '\t'])(
    'refuses a value holding %j, naming the variable and not the value',
    (character) => {
      const message = messageOf(() => renderEnvFile([['SECRET_VALUE', `S3CRET${character}X`]]))
      expect(message).toBe(
        'the value of SECRET_VALUE holds a character an env file cannot carry as is',
      )
    },
  )

  it('refuses a name that is not UPPER_SNAKE_CASE', () => {
    expect(messageOf(() => renderEnvFile([['lab', '1']]))).toBe(
      'env name lab is not UPPER_SNAKE_CASE',
    )
  })

  it('refuses a name given twice', () => {
    expect(
      messageOf(() =>
        renderEnvFile([
          ['A', '1'],
          ['A', '2'],
        ]),
      ),
    ).toBe('env name A is given twice')
  })
})

describe('parseEnvFile', () => {
  it('reads what renderEnvFile wrote', () => {
    const text = renderEnvFile([
      ['A', '1'],
      ['B_2', 'postgres'],
    ])
    expect(parseEnvFile(text)).toEqual({ A: '1', B_2: 'postgres' })
  })

  it('keeps an equals sign inside the value', () => {
    expect(parseEnvFile('TOKEN=abc=def\n')).toEqual({ TOKEN: 'abc=def' })
  })

  it('reads a file with Windows line endings without a trailing carriage return', () => {
    expect(parseEnvFile('A=1\r\nB=2\r\n')).toEqual({ A: '1', B: '2' })
  })

  it('skips blank lines and comments', () => {
    expect(parseEnvFile('# made by setup\n\nA=1\n')).toEqual({ A: '1' })
  })

  it('refuses a line that is not NAME=value, by line number only', () => {
    expect(messageOf(() => parseEnvFile('A=1\nS3CRET text\n'))).toBe(
      'env file line 2 is not NAME=value',
    )
  })
})
