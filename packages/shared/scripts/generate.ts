import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderExpectedCanonical, renderModule } from './codegen.ts'

const root = join(import.meta.dirname, '..')
writeFileSync(join(root, 'src/generated.ts'), renderModule(root))
writeFileSync(join(root, 'fixtures/expected-canonical.json'), renderExpectedCanonical(root))
console.log('wrote src/generated.ts and fixtures/expected-canonical.json')
