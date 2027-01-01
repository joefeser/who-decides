import path from 'node:path'
import { writeNativeExchange } from './hacp-v04-stop-exchange-lib'

const output = path.resolve(process.argv[2] ?? 'docs/contracts/hacp-v04-stop-exchange/fixtures')
const result = writeNativeExchange(output)
console.log(JSON.stringify({ ok: true, output, files: Object.keys(result.files).length + 1, manifestSha256: result.manifestSha256 }))
