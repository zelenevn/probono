import { describe, expect, it } from 'vitest'
import { parseEnvFile, renderEnvFile } from './env-file.ts'

describe('renderEnvFile', () => {
  it('writes one KEY=value line per entry, in order, ending with a newline', () => {
    expect(
      renderEnvFile([
        ['LAB_ACCOUNT_ID', '0.0.1234'],
        ['LOCAL_MODEL', 'llama3.2:3b'],
      ]),
    ).toBe('LAB_ACCOUNT_ID=0.0.1234\nLOCAL_MODEL=llama3.2:3b\n')
  })

  it.each([
    ['a lowercase name', [['lab', '1']]],
    ['a value with a newline', [['A', 'x\ny']]],
    ['a value with a dollar sign', [['A', 'x$y']]],
    ['a value with a quote', [['A', `x"y`]]],
    ['a value with a space', [['A', 'x y']]],
    [
      'a name twice',
      [
        ['A', '1'],
        ['A', '2'],
      ],
    ],
  ])('refuses %s, naming the variable but never its value', (_label, entries) => {
    expect(() => renderEnvFile(entries as [string, string][])).toThrow(/A|lab/)
    expect(() => renderEnvFile(entries as [string, string][])).not.toThrow(/x\$y|x y|x\ny/)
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

  it('skips blank lines and comments', () => {
    expect(parseEnvFile('# made by setup\n\nA=1\n')).toEqual({ A: '1' })
  })

  it('refuses a line that is not KEY=value', () => {
    expect(() => parseEnvFile('just text\n')).toThrow(/line 1/)
  })
})
