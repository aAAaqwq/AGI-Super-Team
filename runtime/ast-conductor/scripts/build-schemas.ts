import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { CONTRACT_SCHEMA_NAMES, generateJsonSchema } from '../packages/contracts/src/json-schemas.js'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(packageRoot, 'config', 'schemas')
mkdirSync(outDir, { recursive: true })

for (const name of CONTRACT_SCHEMA_NAMES) {
  const target = join(outDir, `${name}.schema.json`)
  writeFileSync(target, `${JSON.stringify(generateJsonSchema(name), null, 2)}\n`, 'utf8')
  console.log(`wrote ${target}`)
}
