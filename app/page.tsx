import Console from './console'
import { privateEvidenceEnabled } from '../src/server/evidence-access'

export const dynamic = 'force-dynamic'

export default function Page() {
  return <Console initialPrivateLocal={privateEvidenceEnabled()} />
}
