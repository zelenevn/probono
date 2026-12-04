import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { packageRoot } from '../test/support/fixtures.ts'
import { renderExpectedCanonical, renderModule } from './codegen.ts'

describe('generated files', () => {
  it('src/generated.ts matches the schema and config files', () => {
    expect(readFileSync(join(packageRoot, 'src/generated.ts'), 'utf8')).toBe(
      renderModule(packageRoot),
    )
  })

  it('fixtures/expected-canonical.json matches the valid fixtures', () => {
    expect(readFileSync(join(packageRoot, 'fixtures/expected-canonical.json'), 'utf8')).toBe(
      renderExpectedCanonical(packageRoot),
    )
  })
})
