import { version } from '../src/version.mjs'

export default function handler(_request, response) {
  response.setHeader('Cache-Control', 'no-store')
  response.status(200).json({ name: 'ceramic-doctor', version, transport: 'streamable-http', endpoint: '/mcp', authentication: 'anonymous', reviewScope: ['submitted UI source', 'public HTTP(S)'], documentation: 'https://github.com/The-Utopia-Studio/ceramic-doctor' })
}
